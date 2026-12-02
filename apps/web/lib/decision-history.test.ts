import type { GateEvaluation } from "@rolloutlab/metrics";
import { describe, expect, it } from "vitest";
import {
  buildDecisionHistory,
  explainStop,
  formatDecisionTime,
} from "./decision-history";
import type { RolloutProgress, RolloutState, RolloutTransition } from "./release-api";

function state(
  status: RolloutState["status"],
  percentage: number,
  stageIndex: number | null,
  sequence: number,
): RolloutState {
  return { status, version: status === "not_started" ? null : 2, stageIndex, percentage, sequence };
}

const gate: GateEvaluation = {
  verdict: "pass",
  checks: [
    {
      rule: "max_error_rate",
      verdict: "pass",
      observed: 0.01,
      threshold: 0.02,
      message: "Treatment error rate 1.00% is within the 2.00% limit",
    },
  ],
  breached: [],
  sourceDigest: "0123456789abcdef0123",
  eventCount: 3000,
};

function transition(
  sequence: number,
  action: RolloutTransition["action"],
  from: RolloutState,
  to: RolloutState,
  reason = "",
  extra: Partial<RolloutTransition> = {},
): RolloutTransition {
  return {
    sequence,
    action,
    from,
    to,
    reason,
    actor: sequence % 2 ? "alice" : "bob",
    at: new Date(Date.UTC(2026, 10, 30, 12, sequence * 5)).toISOString(),
    ...extra,
  };
}

const s0 = state("not_started", 0, null, 0);
const s1 = state("running", 5, 0, 1);
const s2 = state("running", 25, 1, 2);
const s3 = state("paused", 25, 1, 3);

const history: RolloutTransition[] = [
  transition(1, "start", s0, s1),
  transition(2, "advance", s1, s2, "", { gate }),
  transition(3, "pause", s2, s3, "  Checkout errors climbing in EU  "),
];

describe("buildDecisionHistory", () => {
  it("lists decisions newest first, whatever order they arrive in", () => {
    const entries = buildDecisionHistory([history[1]!, history[2]!, history[0]!]);
    expect(entries.map((e) => e.sequence)).toEqual([3, 2, 1]);
  });

  it("describes each move with title, change, actor and trimmed reason", () => {
    const [pause, advance, start] = buildDecisionHistory(history);
    expect(start).toMatchObject({
      title: "Started version 2 at 5 %",
      change: "Not started · 0 % → Running · v2 · stage 1 · 5 %",
      actor: "alice",
      reason: null,
      stop: false,
      gate: null,
    });
    expect(advance!.title).toBe("Advanced to stage 2 (25 %)");
    expect(pause).toMatchObject({
      title: "Paused at 25 %",
      change: "Running · v2 · stage 2 · 25 % → Paused · v2 · stage 2 · 25 %",
      reason: "Checkout errors climbing in EU",
      stop: true,
    });
  });

  it("keeps the gate verdict that let an advance through, with a short digest", () => {
    const advance = buildDecisionHistory(history).find((e) => e.action === "advance")!;
    expect(advance.gate).toEqual({
      verdict: "pass",
      eventCount: 3000,
      digest: "0123456789ab",
      checks: gate.checks,
    });
  });

  it("names completion and rollback", () => {
    const done = state("completed", 100, 2, 3);
    const back = state("rolled_back", 0, null, 4);
    const [rollBack, complete] = buildDecisionHistory([
      transition(3, "advance", s2, done, "", { gate: { ...gate, sourceDigest: null } }),
      transition(4, "roll_back", done, back, "Refund bug"),
    ]);
    expect(complete!.title).toBe("Completed at 100 %");
    expect(complete!.gate!.digest).toBeNull();
    expect(rollBack).toMatchObject({ title: "Rolled back", stop: true, reason: "Refund bug" });
    expect(rollBack!.change).toBe("Completed · v2 · stage 3 · 100 % → Rolled back · v2 · 0 %");
  });

  it("returns nothing for a rollout that never started", () => {
    expect(buildDecisionHistory([])).toEqual([]);
  });
});

describe("explainStop", () => {
  it("explains a pause with the decision that caused it", () => {
    const progress: RolloutProgress = { state: s3, history };
    expect(explainStop(progress)).toMatchObject({
      status: "paused",
      entry: { sequence: 3, actor: "alice", reason: "Checkout errors climbing in EU" },
    });
  });

  it("stays quiet while the rollout is running", () => {
    expect(explainStop({ state: s2, history: history.slice(0, 2) })).toBeNull();
  });

  it("does not blame an older stop when the history is out of step with the state", () => {
    const resumed = state("running", 25, 1, 4);
    const progress: RolloutProgress = {
      state: { ...resumed, status: "paused", sequence: 5 },
      history: [...history, transition(4, "resume", s3, resumed)],
    };
    expect(explainStop(progress)).toBeNull();
  });
});

describe("formatDecisionTime", () => {
  it("shows minutes in UTC", () => {
    expect(formatDecisionTime("2026-11-30T12:05:42.123Z")).toBe("2026-11-30 12:05 UTC");
  });

  it("passes unparseable input through", () => {
    expect(formatDecisionTime("yesterday")).toBe("yesterday");
  });
});
