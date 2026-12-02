import { evaluateGates, DEFAULT_GATE_POLICY } from "@rolloutlab/metrics";
import { describe, expect, it } from "vitest";
import { checkDecision, simulateRollback } from "./rollback-proposals.js";
import { INITIAL_STATE, type RolloutState } from "./rollout-state.js";
import type { RolloutVersion } from "./rollouts.js";

const version: RolloutVersion = {
  workspaceId: "w",
  flagKey: "f",
  environmentKey: "e",
  version: 1,
  serve: true,
  stages: [{ percentage: 10 }, { percentage: 100 }],
  salt: "f",
  note: "",
  createdBy: "alice",
  createdAt: "2026-01-01T00:00:00.000Z",
};

const noData = evaluateGates(null, DEFAULT_GATE_POLICY);

function simulate(state: RolloutState, flagArchived = false) {
  return simulateRollback({
    state,
    context: { versions: [version], flagArchived },
    flagDefault: false,
    metrics: null,
    gate: noData,
  });
}

describe("simulateRollback", () => {
  const running: RolloutState = { status: "running", version: 1, stageIndex: 0, percentage: 10, sequence: 1 };

  it("describes the move the state machine would make", () => {
    const result = simulate(running);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.simulation.from).toEqual(running);
    expect(result.simulation.to).toEqual({
      status: "rolled_back",
      version: 1,
      stageIndex: null,
      percentage: 0,
      sequence: 2,
    });
    expect(result.simulation.exposure).toEqual({
      beforePercentage: 10,
      afterPercentage: 0,
      servedInside: true,
      servedAfter: false,
    });
  });

  it("works from paused and completed, and on archived flags", () => {
    expect(simulate({ ...running, status: "paused" }).ok).toBe(true);
    expect(simulate({ ...running, status: "completed", stageIndex: 1, percentage: 100 }).ok).toBe(true);
    expect(simulate(running, true).ok).toBe(true);
  });

  it("refuses when there is nothing to roll back", () => {
    for (const status of ["not_started", "rolled_back"] as const) {
      const result = simulate({ ...INITIAL_STATE, status });
      expect(result).toEqual({ ok: false, problem: expect.stringMatching(/nothing to roll back/) });
    }
  });

  it("does not modify the state it was given", () => {
    const state = { ...running };
    simulate(state);
    expect(state).toEqual(running);
  });
});

describe("checkDecision", () => {
  const pending = { status: "pending" as const, proposedBy: "bob" };

  it("allows another person to approve or reject", () => {
    expect(checkDecision(pending, "approve", "alice")).toEqual({ ok: true });
    expect(checkDecision(pending, "reject", "alice")).toEqual({ ok: true });
  });

  it("refuses self-approval but allows withdrawing by rejection", () => {
    expect(checkDecision(pending, "approve", "bob")).toMatchObject({ ok: false, status: 403 });
    expect(checkDecision(pending, "reject", "bob")).toEqual({ ok: true });
  });

  it("refuses anything that is no longer pending", () => {
    for (const status of ["approved", "rejected", "outdated"] as const) {
      expect(checkDecision({ status, proposedBy: "bob" }, "reject", "alice")).toMatchObject({
        ok: false,
        status: 409,
      });
    }
  });
});
