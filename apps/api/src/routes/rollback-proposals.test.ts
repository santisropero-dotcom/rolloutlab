import { aggregateCohortMetrics } from "@rolloutlab/metrics";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { USER_HEADER } from "../auth.js";
import { CAUSATION_CAVEAT } from "../domain/rollback-proposals.js";
import { syntheticCheckoutTelemetry } from "../domain/telemetry-fixture.js";
import { normaliseEvent } from "../domain/telemetry.js";
import { demoSeed } from "../seed.js";
import { buildServer } from "../server.js";
import { MemoryStore } from "../store.js";

type App = ReturnType<typeof buildServer>;

const fixedNow = () => new Date("2026-01-12T10:00:00.000Z");
const rolloutUrl = (workspace: string, flag: string, environment: string) =>
  `/workspaces/${workspace}/flags/${flag}/environments/${environment}/rollout`;
const production = rolloutUrl("storefront", "new-checkout", "production");
const proposals = `${production}/rollback-proposals`;
const decision = (id: string) => `${proposals}/${id}/decision`;

function as(user: string) {
  return { [USER_HEADER]: user };
}

const scope = { workspaceId: "storefront", flagKey: "new-checkout", environmentKey: "production" };

/** The spec's demo: a 10 % canary whose errors rise to 6 % against a 1 % baseline. */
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

describe("rollback proposals API", () => {
  let app: App;
  let store: MemoryStore;

  beforeEach(async () => {
    store = MemoryStore.fromSeed(demoSeed, fixedNow);
    store.putCohortMetrics("storefront", "new-checkout", "production", degradedCanary, "bob");
    store.transitionRollout(
      "storefront",
      "new-checkout",
      "production",
      { action: "start", baseSequence: 0 },
      "bob",
    );
    app = buildServer({ store, logger: false });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  async function propose(user = "bob", payload: object = { baseSequence: 1, reason: "Canary errors at 6 %" }) {
    return app.inject({ method: "POST", url: proposals, headers: as(user), payload });
  }

  async function decide(id: string, user: string, payload: object) {
    return app.inject({ method: "POST", url: decision(id), headers: as(user), payload });
  }

  async function rollout() {
    return (await app.inject({ method: "GET", url: production, headers: as("carol") })).json();
  }

  it("records a simulated rollback without touching the rollout", async () => {
    const res = await propose();
    expect(res.statusCode).toBe(201);
    const proposal = res.json();
    expect(proposal).toMatchObject({
      status: "pending",
      reason: "Canary errors at 6 %",
      proposedBy: "bob",
      proposedAt: "2026-01-12T10:00:00.000Z",
      baseSequence: 1,
      decision: null,
      outdatedBySequence: null,
    });
    const { simulation } = proposal;
    expect(simulation.from).toMatchObject({ status: "running", percentage: 10, sequence: 1 });
    expect(simulation.to).toEqual({
      status: "rolled_back",
      version: 1,
      stageIndex: null,
      percentage: 0,
      sequence: 2,
    });
    expect(simulation.exposure).toEqual({
      beforePercentage: 10,
      afterPercentage: 0,
      servedInside: true,
      servedAfter: false,
    });
    expect(simulation.observed.eventCount).toBe(degradedCanary.eventCount);
    expect(simulation.observed.sourceDigest).toBe(degradedCanary.sourceDigest);
    expect(simulation.observed.treatment.subjects).toBe(degradedCanary.totals.treatment.subjects);
    expect(simulation.gate.verdict).toBe("fail");
    expect(simulation.gate.breached).toEqual(["max_error_rate", "max_error_rate_increase"]);
    expect(simulation.gate.findings.length).toBe(simulation.gate.breached.length);
    expect(simulation.caveat).toBe(CAUSATION_CAVEAT);

    expect((await rollout()).state).toMatchObject({ status: "running", sequence: 1 });
  });

  it("lists proposals newest first and reads one back", async () => {
    const first = (await propose()).json();
    await decide(first.id, "alice", { decision: "reject", note: "Waiting for the next window" });
    const second = (await propose("alice")).json();

    const list = await app.inject({ method: "GET", url: proposals, headers: as("carol") });
    expect(list.statusCode).toBe(200);
    expect(list.json().items.map((p: { id: string }) => p.id)).toEqual([second.id, first.id]);

    const one = await app.inject({ method: "GET", url: `${proposals}/${first.id}`, headers: as("carol") });
    expect(one.json()).toMatchObject({ id: first.id, status: "rejected" });
  });

  it("lets an owner approve, which rolls back and links the proposal in the history", async () => {
    const { id } = (await propose()).json();
    const res = await decide(id, "alice", { decision: "approve", note: "Agreed, error budget spent" });
    expect(res.statusCode).toBe(200);
    expect(res.json().state).toEqual({
      status: "rolled_back",
      version: 1,
      stageIndex: null,
      percentage: 0,
      sequence: 2,
    });
    expect(res.json().proposal).toMatchObject({
      status: "approved",
      outdatedBySequence: null,
      decision: {
        decision: "approve",
        by: "alice",
        note: "Agreed, error budget spent",
        transitionSequence: 2,
      },
    });
    const last = (await rollout()).history.at(-1);
    expect(last).toMatchObject({
      action: "roll_back",
      actor: "alice",
      proposalId: id,
      reason: `Approved rollback proposal ${id}: Canary errors at 6 %`,
    });
  });

  it("lets a rejection leave the rollout running", async () => {
    const { id } = (await propose()).json();
    const res = await decide(id, "alice", { decision: "reject", note: "Errors are from a payment outage" });
    expect(res.statusCode).toBe(200);
    expect(res.json().proposal).toMatchObject({
      status: "rejected",
      decision: { decision: "reject", by: "alice", transitionSequence: null },
    });
    expect(res.json().state).toMatchObject({ status: "running", sequence: 1 });
  });

  describe("role checks", () => {
    it("lets owners and editors propose but not viewers", async () => {
      expect((await propose("carol")).statusCode).toBe(403);
      expect((await propose("bob")).statusCode).toBe(201);
    });

    it("only lets owners decide", async () => {
      const { id } = (await propose()).json();
      for (const user of ["bob", "carol"]) {
        const res = await decide(id, user, { decision: "approve" });
        expect(res.statusCode).toBe(403);
        expect(res.json().error.code).toBe("FORBIDDEN");
      }
      expect((await rollout()).state.status).toBe("running");
    });

    it("does not let an owner approve their own proposal", async () => {
      const { id } = (await propose("alice")).json();
      const res = await decide(id, "alice", { decision: "approve" });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.message).toMatch(/someone other than its author/);
      expect((await rollout()).state.status).toBe("running");
      // Withdrawing it is fine.
      expect((await decide(id, "alice", { decision: "reject", note: "Withdrawn" })).statusCode).toBe(200);
    });

    it("hides proposals from other workspaces", async () => {
      const { id } = (await propose()).json();
      const read = await app.inject({ method: "GET", url: `${proposals}/${id}`, headers: as("dave") });
      expect(read.statusCode).toBe(404);
      const approve = await decide(id, "dave", { decision: "approve" });
      expect(approve.statusCode).toBe(404);

      const payments = rolloutUrl("payments", "new-checkout", "production");
      const other = await app.inject({
        method: "GET",
        url: `${payments}/rollback-proposals/${id}`,
        headers: as("dave"),
      });
      expect(other.statusCode).toBe(404);
    });

    it("needs a user", async () => {
      const res = await app.inject({ method: "POST", url: proposals, payload: { baseSequence: 1, reason: "x" } });
      expect(res.statusCode).toBe(401);
    });
  });

  describe("validation and conflicts", () => {
    it("needs a reason to propose and a note to reject", async () => {
      expect((await propose("bob", { baseSequence: 1, reason: "   " })).statusCode).toBe(400);
      expect((await propose("bob", { baseSequence: 1 })).statusCode).toBe(400);
      const { id } = (await propose()).json();
      const res = await decide(id, "alice", { decision: "reject" });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe("VALIDATION_FAILED");
      expect((await decide(id, "alice", { decision: "cancel" })).statusCode).toBe(400);
    });

    it("refuses a stale baseSequence", async () => {
      const res = await propose("bob", { baseSequence: 0, reason: "Old view" });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe("CONFLICT");
    });

    it("allows one pending proposal at a time", async () => {
      const first = (await propose()).json();
      const res = await propose("alice");
      expect(res.statusCode).toBe(409);
      expect(res.json().error.details).toEqual({ proposalId: first.id });
    });

    it("refuses to propose when there is nothing to roll back", async () => {
      store.transitionRollout(
        "storefront",
        "new-checkout",
        "production",
        { action: "roll_back", baseSequence: 1, reason: "Manual" },
        "bob",
      );
      const res = await propose("bob", { baseSequence: 2, reason: "Again" });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe("INVALID_TRANSITION");
    });

    it("marks a pending proposal outdated when the rollout moves first", async () => {
      const { id } = (await propose()).json();
      await app.inject({
        method: "POST",
        url: `${production}/transitions`,
        headers: as("bob"),
        payload: { action: "pause", baseSequence: 1, reason: "Investigating" },
      });
      const read = await app.inject({ method: "GET", url: `${proposals}/${id}`, headers: as("carol") });
      expect(read.json()).toMatchObject({ status: "outdated", outdatedBySequence: 2 });

      const res = await decide(id, "alice", { decision: "approve" });
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toMatchObject({
        code: "PROPOSAL_NOT_PENDING",
        details: { status: "outdated" },
      });
      expect((await rollout()).state.status).toBe("paused");

      // A fresh proposal simulates from the paused state.
      const again = await propose("bob", { baseSequence: 2, reason: "Still failing" });
      expect(again.statusCode).toBe(201);
      expect(again.json().simulation.from.status).toBe("paused");
    });

    it("does not decide the same proposal twice", async () => {
      const { id } = (await propose()).json();
      expect((await decide(id, "alice", { decision: "approve" })).statusCode).toBe(200);
      const res = await decide(id, "alice", { decision: "approve" });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.details).toEqual({ status: "approved" });
      expect((await rollout()).history).toHaveLength(2);
    });

    it("answers 404 for an unknown proposal", async () => {
      const res = await decide("rbp_999", "alice", { decision: "approve" });
      expect(res.statusCode).toBe(404);
    });

    it("still allows a rollback on an archived flag", async () => {
      store.updateFlag("storefront", "new-checkout", { archived: true });
      const { id } = (await propose()).json();
      expect((await decide(id, "alice", { decision: "approve" })).json().state.status).toBe(
        "rolled_back",
      );
    });
  });

  it("simulates without metrics when none were computed", async () => {
    const fresh = MemoryStore.fromSeed(demoSeed, fixedNow);
    fresh.transitionRollout(
      "storefront",
      "new-checkout",
      "production",
      { action: "start", baseSequence: 0 },
      "bob",
    );
    const proposal = fresh.proposeRollback(
      "storefront",
      "new-checkout",
      "production",
      { baseSequence: 1, reason: "Precaution" },
      "bob",
    );
    expect(proposal.simulation.observed).toBeNull();
    expect(proposal.simulation.gate).toEqual({
      verdict: "insufficient_data",
      breached: [],
      findings: [],
    });
  });
});
