import {
  aggregateCohortMetrics,
  DEFAULT_GATE_POLICY,
  evaluateGates,
  type CohortMetrics,
  type GateEvaluation,
} from "@rolloutlab/metrics";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { USER_HEADER } from "../auth.js";
import { syntheticCheckoutTelemetry } from "../domain/telemetry-fixture.js";
import type { IngestResult, TelemetryEvent, TelemetryEventInput } from "../domain/telemetry.js";
import { demoSeed } from "../seed.js";
import { buildServer } from "../server.js";
import { MemoryStore } from "../store.js";

/**
 * Telemetry senders retry, overlap and deliver out of order. These tests send
 * the same checkout fixture through the HTTP API in many interleaved ways and
 * check that the stored events, the metrics computed from them and the release
 * gate verdict always come out exactly as for one clean delivery.
 */

type App = FastifyInstance;

const fixedNow = () => new Date("2026-01-12T10:00:00.000Z");
const base = "/workspaces/storefront/flags/new-checkout/environments/production";
const eventsUrl = `${base}/telemetry/events`;
const metricsUrl = `${base}/telemetry/metrics`;
const evaluationUrl = `${base}/rollout/gates/evaluation`;
const sender = { [USER_HEADER]: "bob" };

function canary(treatmentErrorRate: number): TelemetryEventInput[] {
  return syntheticCheckoutTelemetry({
    flagKey: "new-checkout",
    salt: "new-checkout",
    percentage: 10,
    start: "2026-01-12T09:00:00.000Z",
    treatmentErrorRate,
    controlErrorRate: 0.01,
  });
}

const scenarios = [
  { name: "a healthy canary", events: canary(0.01), verdict: "pass" },
  { name: "a degraded canary", events: canary(0.06), verdict: "fail" },
] as const;

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Deterministic Fisher–Yates shuffle (mulberry32), so failures reproduce. */
function shuffled<T>(items: readonly T[], seed: number): T[] {
  let state = seed >>> 0;
  const random = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    const swap = out[i] as T;
    out[i] = out[j] as T;
    out[j] = swap;
  }
  return out;
}

interface Outcome {
  stored: TelemetryEvent[];
  metrics: CohortMetrics;
  evaluation: GateEvaluation;
}

describe("concurrent telemetry delivery", () => {
  const apps: App[] = [];

  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  async function freshApp(): Promise<App> {
    const app = buildServer({ store: MemoryStore.fromSeed(demoSeed, fixedNow), logger: false });
    await app.ready();
    apps.push(app);
    return app;
  }

  async function deliver(app: App, events: TelemetryEventInput[]): Promise<IngestResult> {
    const res = await app.inject({
      method: "POST",
      url: eventsUrl,
      headers: sender,
      payload: { events },
    });
    expect([200, 207]).toContain(res.statusCode);
    return res.json() as IngestResult;
  }

  /** Fires every batch at once and returns the responses in request order. */
  function deliverAll(app: App, batches: TelemetryEventInput[][]): Promise<IngestResult[]> {
    return Promise.all(batches.map((batch) => deliver(app, batch)));
  }

  function totals(results: IngestResult[]) {
    return {
      received: results.reduce((n, r) => n + r.received, 0),
      accepted: results.reduce((n, r) => n + r.accepted, 0),
      duplicates: results.reduce((n, r) => n + r.duplicates, 0),
      rejected: results.flatMap((r) => r.rejected),
    };
  }

  /** What the metrics worker does: read every page, aggregate, publish, judge. */
  async function judge(app: App): Promise<Outcome> {
    const stored: TelemetryEvent[] = [];
    let after: string | null | undefined;
    do {
      const query = new URLSearchParams({ limit: "500" });
      if (after) query.set("after", after);
      const page = await app.inject({ url: `${eventsUrl}?${query}`, headers: sender });
      expect(page.statusCode).toBe(200);
      const body = page.json() as { items: TelemetryEvent[]; nextCursor: string | null };
      stored.push(...body.items);
      after = body.nextCursor;
    } while (after);

    const metrics = aggregateCohortMetrics(stored);
    const put = await app.inject({
      method: "PUT",
      url: metricsUrl,
      headers: sender,
      payload: metrics as unknown as Record<string, unknown>,
    });
    expect(put.statusCode).toBe(200);
    const res = await app.inject({ url: evaluationUrl, headers: sender });
    expect(res.statusCode).toBe(200);
    return { stored, metrics, evaluation: res.json().evaluation as GateEvaluation };
  }

  async function cleanDelivery(events: TelemetryEventInput[]): Promise<Outcome> {
    const app = await freshApp();
    for (const batch of chunks(events, 500)) {
      const result = await deliver(app, batch);
      expect(result.rejected).toEqual([]);
    }
    return judge(app);
  }

  function expectSameOutcome(actual: Outcome, expected: Outcome) {
    expect(actual.stored).toEqual(expected.stored);
    expect(actual.metrics.sourceDigest).toBe(expected.metrics.sourceDigest);
    expect(actual.metrics).toEqual(expected.metrics);
    expect(actual.evaluation).toEqual(expected.evaluation);
  }

  describe.each(scenarios)("for $name", ({ events, verdict }) => {
    it("gives the expected verdict after one clean delivery", async () => {
      const clean = await cleanDelivery(events);
      expect(clean.stored).toHaveLength(events.length);
      expect(clean.evaluation.verdict).toBe(verdict);
    });

    it("stores each event once when every batch is retried concurrently", async () => {
      const clean = await cleanDelivery(events);
      const app = await freshApp();
      const batches = chunks(events, 250);
      const requests = shuffled([...batches, ...batches, ...batches], 6);

      const sum = totals(await deliverAll(app, requests));

      expect(sum).toEqual({
        received: events.length * 3,
        accepted: events.length,
        duplicates: events.length * 2,
        rejected: [],
      });
      expectSameOutcome(await judge(app), clean);
    });

    it("merges overlapping senders that deliver in different orders", async () => {
      const clean = await cleanDelivery(events);
      const app = await freshApp();
      // One sender in order, one newest first with other batch edges, one
      // replaying a random half — all at the same time.
      const forward = chunks(events, 400);
      const backward = chunks([...events].reverse(), 300);
      const half = chunks(shuffled(events, 42).slice(0, events.length / 2), 175);
      const requests = shuffled([...forward, ...backward, ...half], 7);

      const sum = totals(await deliverAll(app, requests));

      expect(sum.accepted).toBe(events.length);
      expect(sum.duplicates).toBe(sum.received - events.length);
      expect(sum.rejected).toEqual([]);
      expectSameOutcome(await judge(app), clean);
    });

    it("keeps the published metrics and verdict when the whole fixture is redelivered", async () => {
      const app = await freshApp();
      await deliverAll(app, chunks(events, 500));
      const first = await judge(app);

      const sum = totals(await deliverAll(app, shuffled(chunks(events, 300), 3)));

      expect(sum).toMatchObject({ accepted: 0, duplicates: events.length, rejected: [] });
      const again = await judge(app);
      expectSameOutcome(again, first);
      expect(again.evaluation.verdict).toBe(verdict);
    });
  });

  it("refuses resent events with different outcomes, so a retry can't flip the verdict", async () => {
    const events = canary(0.06);
    const app = await freshApp();
    await deliverAll(app, chunks(events, 500));
    const before = await judge(app);
    expect(before.evaluation.verdict).toBe("fail");

    // A misbehaving sender reports the treatment errors again as successes,
    // racing against an honest retry of the same batches.
    const flipped = events
      .filter((e) => e.value && e.outcome === "error")
      .map((e) => ({ ...e, outcome: "success" as const }));
    expect(flipped.length).toBeGreaterThan(0);
    const flippedIds = new Set(flipped.map((e) => e.eventId));
    const rewritten = events.map((e) =>
      flippedIds.has(e.eventId) ? { ...e, outcome: "success" as const } : e,
    );
    // Had the rewritten events been accepted, the canary would have passed.
    const ifAccepted = evaluateGates(aggregateCohortMetrics(stamp(rewritten)), DEFAULT_GATE_POLICY);
    expect(ifAccepted.verdict).toBe("pass");

    const requests = shuffled([...chunks(flipped, 7), ...chunks(events, 500)], 11);
    const sum = totals(await deliverAll(app, requests));

    expect(sum.accepted).toBe(0);
    expect(sum.duplicates).toBe(events.length);
    expect(sum.rejected).toHaveLength(flipped.length);
    expect(new Set(sum.rejected.map((r) => r.code))).toEqual(new Set(["CONFLICTING_DUPLICATE"]));
    expect(new Set(sum.rejected.map((r) => r.eventId))).toEqual(flippedIds);
    expectSameOutcome(await judge(app), before);
  });
});

/** The metric fields of raw inputs, as the API would store them. */
function stamp(events: TelemetryEventInput[]) {
  return events.map((e) => ({
    ...e,
    latencyMs: e.latencyMs ?? null,
    occurredAt: new Date(e.occurredAt).toISOString(),
  }));
}
