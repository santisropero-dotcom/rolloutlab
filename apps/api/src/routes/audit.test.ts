import { aggregateCohortMetrics } from "@rolloutlab/metrics";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { USER_HEADER } from "../auth.js";
import { syntheticCheckoutTelemetry } from "../domain/telemetry-fixture.js";
import { normaliseEvent } from "../domain/telemetry.js";
import { demoSeed } from "../seed.js";
import { buildServer } from "../server.js";
import { MemoryStore } from "../store.js";

type App = ReturnType<typeof buildServer>;

const fixedNow = () => new Date("2026-01-12T10:00:00.000Z");
const production = "/workspaces/storefront/flags/new-checkout/environments/production/rollout";
const proposals = `${production}/rollback-proposals`;
const audit = "/workspaces/storefront/audit";

const scope = { workspaceId: "storefront", flagKey: "new-checkout", environmentKey: "production" };

const degradedCanary = aggregateCohortMetrics(
  syntheticCheckoutTelemetry({
    flagKey: "new-checkout",
    salt: "new-checkout",
    percentage: 10,
    start: "2026-01-12T09:00:00.000Z",
    treatmentErrorRate: 0.06,
    controlErrorRate: 0.01,
  }).map((e) => normaliseEvent(scope, e, fixedNow())),
);

function as(user: string) {
  return { [USER_HEADER]: user };
}

interface Entry {
  sequence: number;
  action: string;
  outcome: string;
  actor: string;
  summary: string;
  denialCode: string | null;
  details: Record<string, unknown>;
}

describe("audit API", () => {
  let app: App;
  let store: MemoryStore;

  beforeEach(async () => {
    store = MemoryStore.fromSeed(demoSeed, fixedNow);
    store.putCohortMetrics("storefront", "new-checkout", "production", degradedCanary, "bob");
    app = buildServer({ store, logger: false });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  async function post(url: string, user: string, payload: object) {
    return app.inject({ method: "POST", url, headers: as(user), payload });
  }

  async function entries(user = "alice", query = ""): Promise<Entry[]> {
    const res = await app.inject({ method: "GET", url: `${audit}${query}`, headers: as(user) });
    expect(res.statusCode).toBe(200);
    return res.json().items;
  }

  it("starts with the seeded rollout version", async () => {
    const items = await entries();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      sequence: 1,
      action: "rollout.version_created",
      outcome: "applied",
      actor: "alice",
      summary: "Created rollout version 1: serve true at 10 % → 50 % → 100 %",
      details: { version: 1, stageCount: 3, serve: true },
    });
  });

  it("records the whole rollback review: start, blocked advance, proposal, refusals, approval", async () => {
    expect((await post(`${production}/transitions`, "bob", { action: "start", baseSequence: 0 })).statusCode).toBe(200);
    expect((await post(`${production}/transitions`, "bob", { action: "advance", baseSequence: 1 })).statusCode).toBe(409);
    const proposal = await post(proposals, "bob", { baseSequence: 1, reason: "Canary errors at 6 %" });
    const { id } = proposal.json();
    // A viewer may not propose, an editor may not approve, the author may not approve.
    expect((await post(proposals, "carol", { baseSequence: 1, reason: "me too" })).statusCode).toBe(403);
    expect((await post(`${proposals}/${id}/decision`, "bob", { decision: "approve" })).statusCode).toBe(403);
    store.addMembership({ workspaceId: "storefront", userId: "erin", role: "owner" });
    // Alice approves; then Erin's late approval finds nothing pending.
    expect((await post(`${proposals}/${id}/decision`, "alice", { decision: "approve", note: "Agreed" })).statusCode).toBe(200);
    expect((await post(`${proposals}/${id}/decision`, "erin", { decision: "approve" })).statusCode).toBe(409);

    const items = await entries();
    expect(items.map((e) => [e.sequence, e.action, e.outcome, e.actor, e.denialCode])).toEqual([
      [9, "rollback.approved", "denied", "erin", "PROPOSAL_NOT_PENDING"],
      [8, "rollback.approved", "applied", "alice", null],
      [7, "rollout.transitioned", "applied", "alice", null],
      [6, "rollback.approved", "denied", "bob", "FORBIDDEN"],
      [5, "rollback.proposed", "denied", "carol", "FORBIDDEN"],
      [4, "rollback.proposed", "applied", "bob", null],
      [3, "rollout.transitioned", "denied", "bob", "GATE_BLOCKED"],
      [2, "rollout.transitioned", "applied", "bob", null],
      [1, "rollout.version_created", "applied", "alice", null],
    ]);
    const bySequence = new Map(items.map((e) => [e.sequence, e]));
    expect(bySequence.get(2)?.summary).toBe("start: not_started → running v1 stage 1 (10 %)");
    expect(bySequence.get(3)?.details).toMatchObject({
      transitionAction: "advance",
      gateVerdict: "fail",
      breached: "max_error_rate,max_error_rate_increase",
      metricsDigest: degradedCanary.sourceDigest,
    });
    expect(bySequence.get(4)?.details).toMatchObject({
      proposalId: id,
      baseSequence: 1,
      reason: "Canary errors at 6 %",
      gateVerdict: "fail",
    });
    expect(bySequence.get(5)?.details).toMatchObject({ role: "viewer", permission: "rollback:propose" });
    // The editor is stopped by the role check before the self-approval check.
    expect(bySequence.get(6)?.details).toMatchObject({ role: "editor", proposalId: id });
    expect(bySequence.get(7)?.details).toMatchObject({
      transitionAction: "roll_back",
      transitionSequence: 2,
      proposalId: id,
      outdatedProposals: null,
    });
    expect(bySequence.get(8)).toMatchObject({
      summary: `Approved rollback ${id} proposed by bob`,
      details: { proposalId: id, note: "Agreed", transitionSequence: 2 },
    });
    expect(bySequence.get(9)?.details).toMatchObject({ proposalStatus: "approved" });
  });

  it("records an owner's self-approval attempt and a withdrawal", async () => {
    await post(`${production}/transitions`, "alice", { action: "start", baseSequence: 0 });
    const { id } = (await post(proposals, "alice", { baseSequence: 1, reason: "Errors" })).json();
    expect((await post(`${proposals}/${id}/decision`, "alice", { decision: "approve" })).statusCode).toBe(403);
    await post(`${proposals}/${id}/decision`, "alice", { decision: "reject", note: "Fixed forward" });

    const [withdrawn, selfApproval] = await entries();
    expect(selfApproval).toMatchObject({
      action: "rollback.approved",
      outcome: "denied",
      denialCode: "FORBIDDEN",
      actor: "alice",
      summary: `Could not approve rollback ${id}: A proposal must be approved by someone other than its author`,
    });
    expect(withdrawn).toMatchObject({
      action: "rollback.rejected",
      outcome: "applied",
      summary: `Withdrew rollback ${id}`,
      details: { note: "Fixed forward", transitionSequence: null },
    });
  });

  it("lists proposals a transition made outdated", async () => {
    await post(`${production}/transitions`, "bob", { action: "start", baseSequence: 0 });
    const { id } = (await post(proposals, "bob", { baseSequence: 1, reason: "Errors" })).json();
    await post(`${production}/transitions`, "bob", { action: "pause", baseSequence: 1, reason: "Investigating" });
    const [pause] = await entries();
    expect(pause?.details).toMatchObject({
      transitionAction: "pause",
      reason: "Investigating",
      outdatedProposals: id,
    });
  });

  it("records which gate limits changed, with before and after", async () => {
    const policy = (await app.inject({ method: "GET", url: `${production}/gates`, headers: as("bob") })).json().policy;
    const res = await app.inject({
      method: "PUT",
      url: `${production}/gates`,
      headers: as("bob"),
      payload: { ...policy, maxErrorRate: 0.05, maxP95LatencyMs: 800 },
    });
    expect(res.statusCode).toBe(200);
    const [entry] = await entries("bob", "?action=rollout.gates_updated");
    expect(entry).toMatchObject({
      actor: "bob",
      summary: "Changed release gates: maxErrorRate, maxP95LatencyMs",
      details: {
        changedFields: "maxErrorRate,maxP95LatencyMs",
        "maxErrorRate.before": 0.02,
        "maxErrorRate.after": 0.05,
        "maxP95LatencyMs.before": null,
        "maxP95LatencyMs.after": 800,
      },
    });
  });

  it("does not record refusals for unknown flags, outsiders or anonymous callers", async () => {
    await post("/workspaces/storefront/flags/nope/environments/production/rollout/rollback-proposals", "carol", {
      baseSequence: 0,
      reason: "x",
    });
    await post(proposals, "dave", { baseSequence: 0, reason: "x" });
    await app.inject({ method: "POST", url: proposals, payload: { baseSequence: 0, reason: "x" } });
    expect(await entries()).toHaveLength(1);
  });

  it("does not record conflicts or invalid moves that change nothing", async () => {
    await post(`${production}/transitions`, "bob", { action: "advance", baseSequence: 0 });
    await post(`${production}/transitions`, "bob", { action: "start", baseSequence: 5 });
    expect(await entries()).toHaveLength(1);
  });

  it("filters and pages newest first", async () => {
    await post(`${production}/transitions`, "bob", { action: "start", baseSequence: 0 });
    await post(`${production}/transitions`, "bob", { action: "pause", baseSequence: 1, reason: "a" });
    await post(`${production}/transitions`, "bob", { action: "resume", baseSequence: 2 });

    const first = await app.inject({
      method: "GET",
      url: `${audit}?action=rollout.transitioned&limit=2`,
      headers: as("alice"),
    });
    const page = first.json();
    expect(page.items.map((e: Entry) => e.sequence)).toEqual([4, 3]);
    expect(page.nextBefore).toBe(3);
    const second = await entries("alice", `?action=rollout.transitioned&limit=2&before=${page.nextBefore}`);
    expect(second.map((e) => e.sequence)).toEqual([2]);
    expect(await entries("alice", "?environmentKey=staging")).toEqual([]);
    expect(await entries("alice", "?actor=alice")).toHaveLength(1);
  });

  it("is readable by owners and editors only, per workspace", async () => {
    expect((await app.inject({ method: "GET", url: audit, headers: as("bob") })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: audit, headers: as("carol") })).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: audit, headers: as("dave") })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: audit })).statusCode).toBe(401);
    const payments = await app.inject({ method: "GET", url: "/workspaces/payments/audit", headers: as("dave") });
    expect(payments.json()).toEqual({ items: [], nextBefore: null });
  });

  it("rejects unknown filters and bad paging", async () => {
    for (const query of ["?action=flag.deleted", "?limit=0", "?limit=201", "?before=0"]) {
      const res = await app.inject({ method: "GET", url: `${audit}${query}`, headers: as("alice") });
      expect(res.statusCode, query).toBe(400);
    }
  });

  it("hands out copies, so callers cannot rewrite the log", async () => {
    const page = store.listAuditEntries("storefront", { limit: 10 });
    page.items[0]!.summary = "edited";
    page.items[0]!.details.version = 99;
    const again = store.listAuditEntries("storefront", { limit: 10 });
    expect(again.items[0]).toMatchObject({ summary: expect.stringContaining("Created"), details: { version: 1 } });
  });
});
