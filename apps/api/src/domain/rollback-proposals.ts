/**
 * Simulated rollback proposals: a reviewed way to roll a rollout back.
 *
 * Anyone who can edit flags may propose a rollback. The proposal carries a
 * dry run of the `roll_back` transition: the state the rollout would move to,
 * how exposure changes, and the evidence on the table when it was proposed
 * (the latest cohort metrics and the release-gate verdict). Nothing changes
 * until a workspace owner other than the proposer approves it; approval then
 * applies the `roll_back` transition that was simulated.
 *
 * A proposal is tied to the rollout `sequence` it was simulated against. If
 * the rollout moves first, the simulation no longer describes what approval
 * would do, so the proposal becomes `outdated` and has to be proposed again.
 */

import type { CohortMetrics, GateEvaluation, GateRule, GateVerdict } from "@rolloutlab/metrics";
import { applyTransition, type RolloutState, type TransitionContext } from "./rollout-state.js";

export const PROPOSAL_STATUSES = ["pending", "approved", "rejected", "outdated"] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];

export const PROPOSAL_DECISIONS = ["approve", "reject"] as const;
export type ProposalDecision = (typeof PROPOSAL_DECISIONS)[number];

/**
 * Shown with every simulation. The cohorts run side by side, so a breached
 * guardrail is a strong signal, but it is still a correlation.
 */
export const CAUSATION_CAVEAT =
  "Treatment and control are compared over the same period. A breached guardrail shows " +
  "that treatment did worse, not that the flag caused it; check other changes before concluding.";

export interface CohortSnapshot {
  subjects: number;
  requests: number;
  errors: number;
  errorRate: number | null;
  p95LatencyMs: number | null;
}

export interface RollbackSimulation {
  from: RolloutState;
  to: RolloutState;
  exposure: {
    /** Share of identities inside the rollout now. */
    beforePercentage: number;
    afterPercentage: number;
    /** What the rollout serves to identities inside it, or `null` before any version. */
    servedInside: boolean | null;
    /** What everyone gets after the rollback: the flag's default. */
    servedAfter: boolean;
  };
  /** The latest cohort metrics when proposed, or `null` if none had been computed. */
  observed: {
    eventCount: number;
    sourceDigest: string;
    treatment: CohortSnapshot;
    control: CohortSnapshot;
  } | null;
  gate: {
    verdict: GateVerdict;
    breached: GateRule[];
    /** Sentences for the failed checks, in rule order. */
    findings: string[];
  };
  caveat: string;
}

export interface ProposalDecisionRecord {
  decision: ProposalDecision;
  by: string;
  at: string;
  note: string;
  /** The rollout transition an approval applied. */
  transitionSequence: number | null;
}

export interface RollbackProposal {
  id: string;
  workspaceId: string;
  flagKey: string;
  environmentKey: string;
  status: ProposalStatus;
  reason: string;
  proposedBy: string;
  proposedAt: string;
  /** The rollout `sequence` the simulation was made against. */
  baseSequence: number;
  simulation: RollbackSimulation;
  decision: ProposalDecisionRecord | null;
  /** Set when a later transition made the simulation stale. */
  outdatedBySequence: number | null;
}

export interface SimulationInput {
  state: RolloutState;
  context: TransitionContext;
  flagDefault: boolean;
  metrics: CohortMetrics | null;
  gate: GateEvaluation;
}

export type SimulationResult =
  | { ok: true; simulation: RollbackSimulation }
  | { ok: false; problem: string };

function snapshot(stats: CohortMetrics["totals"]["treatment"]): CohortSnapshot {
  return {
    subjects: stats.subjects,
    requests: stats.requests,
    errors: stats.errors,
    errorRate: stats.errorRate,
    p95LatencyMs: stats.latency?.p95Ms ?? null,
  };
}

/**
 * Dry-runs `roll_back` from `state`. Pure: refuses exactly when the state
 * machine would, and never stores anything.
 */
export function simulateRollback(input: SimulationInput): SimulationResult {
  const result = applyTransition(input.state, "roll_back", input.context);
  if (!result.ok) return { ok: false, problem: result.problem };
  const version = input.context.versions.find((v) => v.version === input.state.version);
  const { metrics, gate } = input;
  return {
    ok: true,
    simulation: {
      from: { ...input.state },
      to: result.state,
      exposure: {
        beforePercentage: input.state.percentage,
        afterPercentage: result.state.percentage,
        servedInside: version?.serve ?? null,
        servedAfter: input.flagDefault,
      },
      observed: metrics && {
        eventCount: metrics.eventCount,
        sourceDigest: metrics.sourceDigest,
        treatment: snapshot(metrics.totals.treatment),
        control: snapshot(metrics.totals.control),
      },
      gate: {
        verdict: gate.verdict,
        breached: [...gate.breached],
        findings: gate.checks.filter((c) => c.verdict === "fail").map((c) => c.message),
      },
      caveat: CAUSATION_CAVEAT,
    },
  };
}

export type DecisionCheck = { ok: true } | { ok: false; status: number; problem: string };

/**
 * Whether `actor` may record `decision` on `proposal`. Only pending proposals
 * can be decided, and nobody approves their own proposal; withdrawing one's
 * own proposal by rejecting it is fine.
 */
export function checkDecision(
  proposal: Pick<RollbackProposal, "status" | "proposedBy">,
  decision: ProposalDecision,
  actor: string,
): DecisionCheck {
  if (proposal.status !== "pending") {
    return { ok: false, status: 409, problem: `The proposal is ${proposal.status}, not pending` };
  }
  if (decision === "approve" && proposal.proposedBy === actor) {
    return {
      ok: false,
      status: 403,
      problem: "A proposal must be approved by someone other than its author",
    };
  }
  return { ok: true };
}
