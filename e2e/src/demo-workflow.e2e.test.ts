import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SCOPE, createClient, dashboardText, flagPath, type Client } from "./api-client.js";
import {
  assertBuilt,
  replayTelemetry,
  runWorkerOnce,
  startApi,
  startWeb,
  type Service,
} from "./stack.js";

/**
 * The five-minute demo, end to end across real processes:
 * a 10 % canary of `new-checkout` for 1,000 synthetic shoppers, treatment
 * errors at 6 % against a 1 % baseline, expansion to 50 % blocked by the
 * release gate, and a reviewed rollback — checked through the API, the
 * replay CLI, the metrics worker and the server-rendered release dashboard.
 */

const rollout = `${flagPath()}/rollout`;
const dashboard = `/releases/${SCOPE.workspaceId}/${SCOPE.flagKey}/${SCOPE.environmentKey}`;
const audit = `/workspaces/${SCOPE.workspaceId}/audit`;

interface RolloutState {
  status: string;
  percentage: number;
  sequence: number;
  version: number | null;
}

interface Progress {
  state: RolloutState;
  history: { action: string; actor: string; reason?: string; proposalId?: string }[];
}

interface ApiError {
  error: { code: string; message: string; details?: { gate?: { verdict: string; breached: string[] } } };
}

interface GateReport {
  evaluation: { verdict: string; breached: string[]; eventCount: number; sourceDigest: string | null };
}

interface MetricsReport {
  metrics: { eventCount: number; sourceDigest: string };
}

const DEGRADED = { percentage: 10, treatmentErrorRate: 0.06, controlErrorRate: 0.01 };
const HEALTHY = { percentage: 10, treatmentErrorRate: 0.01, controlErrorRate: 0.01 };

describe.sequential("degraded canary: blocked expansion and reviewed rollback", () => {
  let api: Service;
  let web: Service;
  let client: Client;

  beforeAll(async () => {
    assertBuilt();
    api = await startApi();
    web = await startWeb(api.url);
    client = createClient(api.url);
  });

  afterAll(async () => {
    await web?.stop();
    await api?.stop();
  });

  it("starts from the seeded, not yet started rollout", async () => {
    const progress = await client.get<Progress>(rollout, "carol");
    expect(progress.status).toBe(200);
    expect(progress.body.state).toMatchObject({ status: "not_started", percentage: 0, sequence: 0 });

    const page = await dashboardText(web.url, dashboard);
    expect(page.status).toBe(200);
    expect(page.text).toContain("Release dashboard: new-checkout");
    expect(page.text).toContain("Not started");
    expect(page.text).toContain("No metrics yet");
  });

  it("starts the 10 % canary; without metrics the gate waits for data", async () => {
    const started = await client.post<Progress>(`${rollout}/transitions`, "bob", {
      action: "start",
      baseSequence: 0,
    });
    expect(started.status).toBe(200);
    expect(started.body.state).toMatchObject({ status: "running", percentage: 10, sequence: 1, version: 1 });

    const early = await client.post<ApiError>(`${rollout}/transitions`, "bob", {
      action: "advance",
      baseSequence: 1,
    });
    expect(early.status).toBe(409);
    expect(early.body.error.code).toBe("GATE_BLOCKED");
    expect(early.body.error.details?.gate?.verdict).toBe("insufficient_data");
  });

  let digest: string;

  it("replays the degraded fixture; a second replay stores nothing new", async () => {
    expect(await replayTelemetry(api.url, DEGRADED)).toEqual({
      received: 3000,
      accepted: 3000,
      duplicates: 0,
      rejected: 0,
    });
    expect(await replayTelemetry(api.url, DEGRADED)).toEqual({
      received: 3000,
      accepted: 0,
      duplicates: 3000,
      rejected: 0,
    });
  });

  it("aggregates cohort metrics in the worker, identically on a rerun", async () => {
    const [first] = await runWorkerOnce(api.url);
    expect(first).toMatchObject({ status: "published", eventCount: 3000 });
    const metrics = await client.get<MetricsReport>(`${flagPath()}/telemetry/metrics`, "carol");
    expect(metrics.status).toBe(200);
    expect(metrics.body.metrics.eventCount).toBe(3000);
    digest = metrics.body.metrics.sourceDigest;

    await runWorkerOnce(api.url);
    const again = await client.get<MetricsReport>(`${flagPath()}/telemetry/metrics`, "carol");
    expect(again.body.metrics.sourceDigest).toBe(digest);
  });

  it("blocks expansion to 50 % and names the breached rules", async () => {
    const gate = await client.get<GateReport>(`${rollout}/gates/evaluation`, "carol");
    expect(gate.body.evaluation).toMatchObject({
      verdict: "fail",
      breached: ["max_error_rate", "max_error_rate_increase"],
      eventCount: 3000,
      sourceDigest: digest,
    });

    const blocked = await client.post<ApiError>(`${rollout}/transitions`, "bob", {
      action: "advance",
      baseSequence: 1,
    });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe("GATE_BLOCKED");
    expect(blocked.body.error.message).toMatch(/Treatment error rate [\d.]+ % is above the 2 % limit/);
    expect(blocked.body.error.details?.gate?.breached).toEqual(["max_error_rate", "max_error_rate_increase"]);

    const progress = await client.get<Progress>(rollout, "carol");
    expect(progress.body.state).toMatchObject({ status: "running", percentage: 10, sequence: 1 });
  });

  it("shows the blocked verdict and the metric trends on the dashboard", async () => {
    const page = await dashboardText(web.url, dashboard);
    expect(page.status).toBe(200);
    expect(page.text).toContain("Running");
    expect(page.text).toContain("Blocked — A release gate is breached; expansion is blocked.");
    expect(page.text).toContain("max_error_rate_increase");
    expect(page.text).toContain("3000 events in");
    expect(page.text).toContain("they do not show the change caused the difference");
  });

  let proposalId: string;

  it("lets an editor propose a simulated rollback, but not a viewer", async () => {
    const viewer = await client.post<ApiError>(`${rollout}/rollback-proposals`, "carol", {
      baseSequence: 1,
      reason: "Viewers can't propose",
    });
    expect(viewer.status).toBe(403);

    const proposed = await client.post<{
      id: string;
      status: string;
      simulation: {
        to: RolloutState;
        gate: { verdict: string };
        observed: { sourceDigest: string };
        caveat: string;
      };
    }>(`${rollout}/rollback-proposals`, "bob", {
      baseSequence: 1,
      reason: "Canary errors at 6 % against a 1 % baseline",
    });
    expect(proposed.status).toBe(201);
    expect(proposed.body.status).toBe("pending");
    expect(proposed.body.simulation.to).toMatchObject({ status: "rolled_back", percentage: 0 });
    expect(proposed.body.simulation.gate.verdict).toBe("fail");
    expect(proposed.body.simulation.observed.sourceDigest).toBe(digest);
    expect(proposed.body.simulation.caveat).toMatch(/not that the flag caused it/);
    proposalId = proposed.body.id;

    // A simulation only: the canary is still running.
    const progress = await client.get<Progress>(rollout, "carol");
    expect(progress.body.state.status).toBe("running");
  });

  it("only an owner who did not propose it can approve the rollback", async () => {
    const decision = `${rollout}/rollback-proposals/${proposalId}/decision`;
    expect((await client.post(decision, "bob", { decision: "approve" })).status).toBe(403);
    expect((await client.post(decision, "dave", { decision: "approve" })).status).toBe(404);

    const approved = await client.post(decision, "alice", {
      decision: "approve",
      note: "Error budget spent",
    });
    expect(approved.status).toBe(200);

    const progress = await client.get<Progress>(rollout, "carol");
    expect(progress.body.state).toMatchObject({ status: "rolled_back", percentage: 0, sequence: 2 });
    const last = progress.body.history.at(-1);
    expect(last).toMatchObject({ action: "roll_back", actor: "alice", proposalId });
    expect(last?.reason).toContain(`Approved rollback proposal ${proposalId}`);

    expect((await client.post(decision, "alice", { decision: "approve" })).status).toBe(409);
  });

  it("keeps every decision, including the refusals, in the audit log", async () => {
    expect((await client.get(audit, "carol")).status).toBe(403);
    expect((await client.get(audit, "dave")).status).toBe(404);

    const entries = await client.get<{
      items: { action: string; outcome: string; actor: string; denialCode: string | null }[];
    }>(audit, "alice");
    expect(entries.status).toBe(200);
    const trail = [...entries.body.items]
      .reverse()
      .map((e) => [e.action, e.outcome, e.actor, e.denialCode ?? null]);
    expect(trail).toEqual([
      ["rollout.version_created", "applied", "alice", null],
      ["rollout.transitioned", "applied", "bob", null],
      ["rollout.transitioned", "denied", "bob", "GATE_BLOCKED"],
      ["rollout.transitioned", "denied", "bob", "GATE_BLOCKED"],
      ["rollback.proposed", "denied", "carol", "FORBIDDEN"],
      ["rollback.proposed", "applied", "bob", null],
      ["rollback.approved", "denied", "bob", "FORBIDDEN"],
      ["rollout.transitioned", "applied", "alice", null],
      ["rollback.approved", "applied", "alice", null],
      ["rollback.approved", "denied", "alice", "PROPOSAL_NOT_PENDING"],
    ]);
  });

  it("shows why the rollout stopped on the dashboard", async () => {
    const page = await dashboardText(web.url, dashboard);
    expect(page.status).toBe(200);
    expect(page.text).toContain("Rolled back");
    expect(page.text).toContain(`Approved rollback proposal ${proposalId}`);
    expect(page.text).toContain("Canary errors at 6 % against a 1 % baseline");
  });
});

describe.sequential("healthy canary: the gate lets the rollout widen", () => {
  let api: Service;
  let client: Client;

  beforeAll(async () => {
    assertBuilt();
    api = await startApi();
    client = createClient(api.url);
  });

  afterAll(async () => {
    await api?.stop();
  });

  it("advances 10 % → 50 % → 100 % once the cohorts look alike", async () => {
    expect((await client.post(`${rollout}/transitions`, "bob", { action: "start", baseSequence: 0 })).status).toBe(200);
    expect(await replayTelemetry(api.url, HEALTHY)).toMatchObject({ accepted: 3000, rejected: 0 });
    expect((await runWorkerOnce(api.url))[0]).toMatchObject({ status: "published" });

    const gate = await client.get<GateReport>(`${rollout}/gates/evaluation`, "carol");
    expect(gate.body.evaluation).toMatchObject({ verdict: "pass", breached: [] });

    const half = await client.post<Progress & { transition: { gate: { verdict: string } } }>(
      `${rollout}/transitions`,
      "bob",
      { action: "advance", baseSequence: 1 },
    );
    expect(half.status).toBe(200);
    expect(half.body.state).toMatchObject({ status: "running", percentage: 50 });
    expect(half.body.transition.gate.verdict).toBe("pass");

    const full = await client.post<Progress>(`${rollout}/transitions`, "bob", {
      action: "advance",
      baseSequence: 2,
    });
    expect(full.status).toBe(200);
    expect(full.body.state).toMatchObject({ status: "completed", percentage: 100 });
  });
});
