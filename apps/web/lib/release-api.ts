import type { CohortMetrics, GateEvaluation, GatePolicy } from "@rolloutlab/metrics";

/**
 * Read-only client for the release dashboard. It runs on the server only, so
 * the API address and the synthetic user never reach the browser.
 */

export interface ReleaseTarget {
  workspaceId: string;
  flagKey: string;
  environmentKey: string;
}

/** The rollout everyone tries first: the storefront checkout canary. */
export const DEFAULT_RELEASE_TARGET: Readonly<ReleaseTarget> = Object.freeze({
  workspaceId: "storefront",
  flagKey: "new-checkout",
  environmentKey: "production",
});

export type RolloutStatus = "not_started" | "running" | "paused" | "completed" | "rolled_back";

export interface RolloutState {
  status: RolloutStatus;
  version: number | null;
  stageIndex: number | null;
  percentage: number;
  sequence: number;
}

export interface RolloutTransition {
  sequence: number;
  action: string;
  from: RolloutState;
  to: RolloutState;
  reason: string;
  actor: string;
  at: string;
  gate?: GateEvaluation;
}

export interface RolloutProgress {
  state: RolloutState;
  history: RolloutTransition[];
}

export interface StoredMetrics {
  metrics: CohortMetrics;
  computedAt: string;
  computedBy: string;
}

export interface GateReport {
  policy: { policy: GatePolicy; source: "default" | "custom" };
  evaluation: GateEvaluation;
  metricsComputedAt: string | null;
  evaluatedAt: string;
}

export interface ReleaseDashboardData {
  target: ReleaseTarget;
  progress: RolloutProgress;
  /** `null` until the metrics worker has published a report. */
  metrics: StoredMetrics | null;
  gates: GateReport;
}

export interface ReleaseApiConfig {
  apiUrl: string;
  user: string;
}

/**
 * `ROLLOUTLAB_API_URL` (default `http://localhost:4000`) and
 * `ROLLOUTLAB_DASHBOARD_USER` (default `carol`, a viewer in the demo seed —
 * the dashboard never writes).
 */
export function releaseApiConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ReleaseApiConfig {
  const apiUrl = (env.ROLLOUTLAB_API_URL?.trim() || "http://localhost:4000").replace(/\/+$/, "");
  const user = env.ROLLOUTLAB_DASHBOARD_USER?.trim() || "carol";
  return { apiUrl, user };
}

export class ReleaseApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
  ) {
    super(message);
    this.name = "ReleaseApiError";
  }
}

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Route segments come from the URL, so only plain keys are accepted. */
export function parseReleaseTarget(params: Record<string, string | undefined>): ReleaseTarget | null {
  const { workspaceId, flagKey, environmentKey } = params;
  if (![workspaceId, flagKey, environmentKey].every((v) => typeof v === "string" && SEGMENT.test(v))) {
    return null;
  }
  return { workspaceId, flagKey, environmentKey } as ReleaseTarget;
}

export function releasePath(target: ReleaseTarget): string {
  return `/releases/${[target.workspaceId, target.flagKey, target.environmentKey]
    .map(encodeURIComponent)
    .join("/")}`;
}

export async function loadReleaseDashboard(
  target: ReleaseTarget,
  config: ReleaseApiConfig = releaseApiConfig(),
  doFetch: typeof fetch = fetch,
): Promise<ReleaseDashboardData> {
  const base = `${config.apiUrl}/${[
    "workspaces",
    target.workspaceId,
    "flags",
    target.flagKey,
    "environments",
    target.environmentKey,
  ]
    .map(encodeURIComponent)
    .join("/")}`;

  async function get<T>(path: string, allowNotFound = false): Promise<T | null> {
    const response = await doFetch(`${base}/${path}`, {
      headers: { "x-rolloutlab-user": config.user, accept: "application/json" },
      cache: "no-store",
    });
    const text = await response.text();
    if (response.status === 404 && allowNotFound) return null;
    if (!response.ok) {
      let code: string | undefined;
      let message = `API answered ${response.status}`;
      try {
        const body = JSON.parse(text) as { error?: { code?: string; message?: string } };
        code = body.error?.code;
        if (body.error?.message) message = body.error.message;
      } catch {
        // Not JSON; keep the status line.
      }
      throw new ReleaseApiError(response.status, code, message);
    }
    return JSON.parse(text) as T;
  }

  // Rollout first: it fails with 404 for an unknown workspace, flag or
  // environment, which is the error worth showing. Only then is a 404 on
  // metrics known to mean "nothing computed yet".
  const progress = (await get<RolloutProgress>("rollout")) as RolloutProgress;
  const [metrics, gates] = await Promise.all([
    get<StoredMetrics>("telemetry/metrics", true),
    get<GateReport>("rollout/gates/evaluation") as Promise<GateReport>,
  ]);
  return { target, progress, metrics, gates };
}
