import type { GateCheck, GateVerdict } from "@rolloutlab/metrics";
import type { RolloutProgress, RolloutState, RolloutTransition } from "./release-api";

/**
 * Turns the rollout's transition history into entries a reviewer can read:
 * who moved the rollout, from where to where, why, and — for an advance —
 * which gate verdict let it through.
 */

export const STATUS_LABEL: Record<RolloutState["status"], string> = {
  not_started: "Not started",
  running: "Running",
  paused: "Paused",
  completed: "Completed",
  rolled_back: "Rolled back",
};

/** Actions that stop exposure from growing; the history highlights them. */
const STOP_ACTIONS = new Set(["pause", "roll_back"]);

export interface DecisionGate {
  verdict: GateVerdict;
  eventCount: number;
  /** First 12 hex characters of the judged metrics' digest, or `null`. */
  digest: string | null;
  checks: GateCheck[];
}

export interface DecisionEntry {
  sequence: number;
  action: string;
  /** Short heading, e.g. "Advanced to stage 2 (25 %)". */
  title: string;
  /** Where the rollout was and where it went, e.g. "Running · 10 % → Paused · 10 %". */
  change: string;
  actor: string;
  at: string;
  /** The reason given, or `null` when none was (only start/advance/resume may omit it). */
  reason: string | null;
  /** True for pause and roll back, the decisions that stop a rollout. */
  stop: boolean;
  gate: DecisionGate | null;
}

function stageLabel(state: RolloutState): string {
  return state.stageIndex === null ? "" : `stage ${state.stageIndex + 1}`;
}

function describeState(state: RolloutState): string {
  const parts = [STATUS_LABEL[state.status]];
  if (state.version !== null) parts.push(`v${state.version}`);
  const stage = stageLabel(state);
  if (stage) parts.push(stage);
  parts.push(`${state.percentage} %`);
  return parts.join(" · ");
}

function titleFor(transition: RolloutTransition): string {
  const { action, to } = transition;
  switch (action) {
    case "start":
      return `Started version ${to.version ?? "?"} at ${to.percentage} %`;
    case "advance":
      return to.status === "completed"
        ? `Completed at ${to.percentage} %`
        : `Advanced to ${stageLabel(to) || "next stage"} (${to.percentage} %)`;
    case "pause":
      return `Paused at ${to.percentage} %`;
    case "resume":
      return `Resumed at ${to.percentage} %`;
    case "roll_back":
      return "Rolled back";
    default:
      return action;
  }
}

function gateFor(transition: RolloutTransition): DecisionGate | null {
  const gate = transition.gate;
  if (!gate) return null;
  return {
    verdict: gate.verdict,
    eventCount: gate.eventCount,
    digest: gate.sourceDigest ? gate.sourceDigest.slice(0, 12) : null,
    checks: gate.checks,
  };
}

/** Every transition as a readable entry, newest first. */
export function buildDecisionHistory(history: readonly RolloutTransition[]): DecisionEntry[] {
  return [...history]
    .sort((a, b) => b.sequence - a.sequence)
    .map((transition) => ({
      sequence: transition.sequence,
      action: transition.action,
      title: titleFor(transition),
      change: `${describeState(transition.from)} → ${describeState(transition.to)}`,
      actor: transition.actor,
      at: transition.at,
      reason: transition.reason.trim() === "" ? null : transition.reason.trim(),
      stop: STOP_ACTIONS.has(transition.action),
      gate: gateFor(transition),
    }));
}

export interface StopExplanation {
  status: "paused" | "rolled_back";
  /** The decision that put the rollout where it is now. */
  entry: DecisionEntry;
}

/**
 * When the rollout is paused or rolled back, the decision that stopped it.
 * Only the latest transition counts, and only if it is the one that led to
 * the current state; otherwise there is nothing to explain.
 */
export function explainStop(progress: RolloutProgress): StopExplanation | null {
  const { state } = progress;
  if (state.status !== "paused" && state.status !== "rolled_back") return null;
  const [latest] = buildDecisionHistory(progress.history);
  if (!latest || latest.sequence !== state.sequence || !latest.stop) return null;
  return { status: state.status, entry: latest };
}

/** `2026-11-30T12:05:00.000Z` → `2026-11-30 12:05 UTC`; other input is returned as is. */
export function formatDecisionTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}
