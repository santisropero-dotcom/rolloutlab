import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

/**
 * Starts the built services as separate processes, the way a reviewer runs
 * them: the API (`node apps/api/dist/server.js`), the release dashboard
 * (`next start`), the telemetry replay CLI and the metrics worker (`--once`).
 * Run `pnpm build` first; `pnpm e2e` does that.
 */

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const API_ENTRY = path.join(ROOT, "apps/api/dist/server.js");
const WORKER_ENTRY = path.join(ROOT, "apps/worker/dist/index.js");
const WEB_DIR = path.join(ROOT, "apps/web");
const NEXT_BIN = path.join(WEB_DIR, "node_modules/.bin/next");
const TSX_BIN = path.join(ROOT, "apps/api/node_modules/.bin/tsx");

export function assertBuilt(): void {
  const missing = [
    [API_ENTRY, "API"],
    [WORKER_ENTRY, "worker"],
    [path.join(WEB_DIR, ".next/BUILD_ID"), "web"],
  ].filter(([file]) => !existsSync(file as string));
  if (missing.length > 0) {
    throw new Error(
      `Build first (pnpm build); missing ${missing.map(([, name]) => name).join(", ")}`,
    );
  }
}

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/** A long-running service; output is kept so a failing test can show it. */
export class Service {
  private output = "";
  private exited: number | null = null;

  private constructor(
    readonly name: string,
    readonly url: string,
    private readonly child: ChildProcess,
  ) {
    const keep = (chunk: Buffer) => {
      this.output = (this.output + chunk.toString()).slice(-20_000);
    };
    child.stdout?.on("data", keep);
    child.stderr?.on("data", keep);
    child.on("exit", (code) => {
      this.exited = code ?? -1;
    });
  }

  static async start(
    name: string,
    command: string,
    args: string[],
    options: { cwd: string; env: NodeJS.ProcessEnv; url: string },
  ): Promise<Service> {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1", ...options.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const service = new Service(name, options.url, child);
    await service.waitForHealth();
    return service;
  }

  private async waitForHealth(timeoutMs = 60_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.exited !== null) {
        throw new Error(`${this.name} exited with ${this.exited}:\n${this.output}`);
      }
      try {
        const response = await fetch(`${this.url}/health`);
        if (response.ok) return;
      } catch {
        // Not listening yet.
      }
      await sleep(200);
    }
    throw new Error(`${this.name} did not answer /health within ${timeoutMs} ms:\n${this.output}`);
  }

  get log(): string {
    return this.output;
  }

  async stop(): Promise<void> {
    if (this.exited !== null) return;
    const done = new Promise<void>((resolve) => this.child.once("exit", () => resolve()));
    this.child.kill("SIGTERM");
    const timer = setTimeout(() => this.child.kill("SIGKILL"), 5_000);
    await done;
    clearTimeout(timer);
  }
}

export async function startApi(): Promise<Service> {
  const port = await freePort();
  return Service.start("api", process.execPath, [API_ENTRY], {
    cwd: path.join(ROOT, "apps/api"),
    env: { API_PORT: String(port) },
    url: `http://127.0.0.1:${port}`,
  });
}

export async function startWeb(apiUrl: string): Promise<Service> {
  const port = await freePort();
  return Service.start("web", NEXT_BIN, ["start", "-p", String(port), "-H", "127.0.0.1"], {
    cwd: WEB_DIR,
    env: { ROLLOUTLAB_API_URL: apiUrl, ROLLOUTLAB_DASHBOARD_USER: "carol" },
    url: `http://127.0.0.1:${port}`,
  });
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs a command to completion. */
export async function run(
  command: string,
  args: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv },
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

export interface ReplayOptions {
  percentage: number;
  treatmentErrorRate: number;
  controlErrorRate: number;
}

export interface ReplayTotals {
  received: number;
  accepted: number;
  duplicates: number;
  rejected: number;
}

/** `pnpm --filter @rolloutlab/api telemetry:replay`, against the given API. */
export async function replayTelemetry(apiUrl: string, options: ReplayOptions): Promise<ReplayTotals> {
  const result = await run(
    TSX_BIN,
    [
      "src/replay-telemetry.ts",
      "--api",
      apiUrl,
      "--percentage",
      String(options.percentage),
      "--treatment-error-rate",
      String(options.treatmentErrorRate),
      "--control-error-rate",
      String(options.controlErrorRate),
    ],
    { cwd: path.join(ROOT, "apps/api") },
  );
  if (result.code !== 0) throw new Error(`replay failed (${result.code}): ${result.stderr}`);
  const last = result.stdout.trim().split("\n").at(-1) ?? "";
  return JSON.parse(last) as ReplayTotals;
}

export interface WorkerMetricsLine {
  msg: string;
  status: string;
  [key: string]: unknown;
}

/** One metrics worker pass (`node dist/index.js --once`); returns its `metrics` log lines. */
export async function runWorkerOnce(apiUrl: string): Promise<WorkerMetricsLine[]> {
  const result = await run(process.execPath, [WORKER_ENTRY, "--once"], {
    cwd: path.join(ROOT, "apps/worker"),
    env: { ROLLOUTLAB_API_URL: apiUrl },
  });
  if (result.code !== 0) {
    throw new Error(`worker failed (${result.code}): ${result.stdout}\n${result.stderr}`);
  }
  return result.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as WorkerMetricsLine)
    .filter((line) => line.msg === "metrics");
}
