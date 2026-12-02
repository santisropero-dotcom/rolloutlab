/**
 * Audit entries for rollout decisions.
 *
 * Every change to a rollout plan, its stage, its release gates or a rollback
 * proposal leaves one entry, and so does every refused attempt to move a
 * rollout or decide a rollback (a missing role, self-approval, a blocked
 * gate). Entries are append-only: the store has no way to edit or remove one.
 */

export const AUDIT_ACTIONS = [
  "rollout.version_created",
  "rollout.transitioned",
  "rollout.gates_updated",
  "rollback.proposed",
  "rollback.approved",
  "rollback.rejected",
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

export const AUDIT_OUTCOMES = ["applied", "denied"] as const;
export type AuditOutcome = (typeof AUDIT_OUTCOMES)[number];

export interface AuditScope {
  workspaceId: string;
  flagKey: string;
  environmentKey: string;
}

export interface AuditEntry extends AuditScope {
  /** Gap-free per workspace, starting at 1. */
  sequence: number;
  action: AuditAction;
  outcome: AuditOutcome;
  actor: string;
  at: string;
  /** One sentence a reviewer can read without opening `details`. */
  summary: string;
  /** Error code for a denied attempt, e.g. `FORBIDDEN` or `GATE_BLOCKED`. */
  denialCode: string | null;
  /** Ids and small values that tie the entry to what it changed. */
  details: Record<string, string | number | boolean | null>;
}

export type NewAuditEntry = Omit<AuditEntry, "sequence" | "at" | "denialCode"> & {
  denialCode?: string;
};

export const DEFAULT_AUDIT_PAGE_SIZE = 50;
export const MAX_AUDIT_PAGE_SIZE = 200;

export interface AuditFilter {
  flagKey?: string;
  environmentKey?: string;
  action?: AuditAction;
  outcome?: AuditOutcome;
  actor?: string;
  /** Only entries with a smaller `sequence`; pass the previous page's `nextBefore`. */
  before?: number;
  limit: number;
}

export interface AuditPage {
  items: AuditEntry[];
  /** `null` on the last page. */
  nextBefore: number | null;
}

/** Newest first, filtered, one page. `entries` must be oldest first. */
export function pageAuditEntries(entries: readonly AuditEntry[], filter: AuditFilter): AuditPage {
  const items: AuditEntry[] = [];
  let nextBefore: number | null = null;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    if (filter.before !== undefined && entry.sequence >= filter.before) continue;
    if (!matches(entry, filter)) continue;
    if (items.length === filter.limit) {
      nextBefore = items.at(-1)!.sequence;
      break;
    }
    items.push(entry);
  }
  return { items, nextBefore };
}

function matches(entry: AuditEntry, filter: AuditFilter): boolean {
  return (
    (filter.flagKey === undefined || entry.flagKey === filter.flagKey) &&
    (filter.environmentKey === undefined || entry.environmentKey === filter.environmentKey) &&
    (filter.action === undefined || entry.action === filter.action) &&
    (filter.outcome === undefined || entry.outcome === filter.outcome) &&
    (filter.actor === undefined || entry.actor === filter.actor)
  );
}

/** Short form of a rollout state for summaries: `running v2 stage 1 (25 %)`. */
export function describeState(state: {
  status: string;
  version: number | null;
  stageIndex: number | null;
  percentage: number;
}): string {
  if (state.version === null) return state.status;
  const stage = state.stageIndex === null ? "" : ` stage ${state.stageIndex + 1}`;
  return `${state.status} v${state.version}${stage} (${state.percentage} %)`;
}
