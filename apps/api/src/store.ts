import type { FlagConfig, FlagTargeting, TargetingRule } from "@rolloutlab/evaluator";
import {
  DEFAULT_GATE_POLICY,
  describeBlock,
  evaluateGates,
  type CohortMetrics,
  type GateEvaluation,
  type GatePolicy,
} from "@rolloutlab/metrics";
import {
  describeState,
  pageAuditEntries,
  type AuditEntry,
  type AuditFilter,
  type AuditPage,
  type NewAuditEntry,
} from "./domain/audit.js";
import {
  checkDecision,
  simulateRollback,
  type ProposalDecision,
  type RollbackProposal,
} from "./domain/rollback-proposals.js";
import {
  applyTransition,
  INITIAL_STATE,
  type RolloutState,
  type TransitionAction,
} from "./domain/rollout-state.js";
import type { NewRolloutVersion, RolloutVersion } from "./domain/rollouts.js";
import {
  compareEvents,
  eventProblems,
  normaliseEvent,
  type EventPosition,
  type IngestResult,
  type TelemetryEvent,
  type TelemetryEventInput,
} from "./domain/telemetry.js";
import type {
  Environment,
  Flag,
  FlagPatch,
  Membership,
  NewEnvironment,
  NewFlag,
  Workspace,
} from "./domain/types.js";
import { ApiError } from "./errors.js";

export interface RolloutTransition {
  sequence: number;
  action: TransitionAction;
  from: RolloutState;
  to: RolloutState;
  reason: string;
  actor: string;
  at: string;
  /** The release-gate evaluation that allowed an `advance`; absent for other actions. */
  gate?: GateEvaluation;
  /** The rollback proposal whose approval made this move, if any. */
  proposalId?: string;
}

export interface NewTransition {
  action: TransitionAction;
  /** The `sequence` the caller saw; a mismatch means someone moved first. */
  baseSequence: number;
  reason?: string;
}

export interface NewRollbackProposal {
  /** The rollout `sequence` the proposer saw. */
  baseSequence: number;
  reason: string;
}

export interface RollbackDecisionInput {
  decision: ProposalDecision;
  note?: string;
}

export interface TelemetryPage {
  items: TelemetryEvent[];
  total: number;
  /** Pass as `after` to get the next page; `null` on the last page. */
  nextCursor: string | null;
}

export interface StoredMetrics {
  workspaceId: string;
  flagKey: string;
  environmentKey: string;
  metrics: CohortMetrics;
  computedAt: string;
  /** User the worker reported as. */
  computedBy: string;
}

export interface StoredGatePolicy {
  workspaceId: string;
  flagKey: string;
  environmentKey: string;
  policy: GatePolicy;
  /** `default` until someone saves a policy for this flag and environment. */
  source: "default" | "custom";
  updatedAt: string | null;
  updatedBy: string | null;
}

export interface GateReport {
  workspaceId: string;
  flagKey: string;
  environmentKey: string;
  policy: StoredGatePolicy;
  evaluation: GateEvaluation;
  /** When the judged metrics were computed, or `null` if there are none yet. */
  metricsComputedAt: string | null;
  evaluatedAt: string;
}

export interface StoreSeed {
  workspaces: Workspace[];
  memberships: Membership[];
  environments?: Array<NewEnvironment & { workspaceId: string }>;
  flags?: Array<NewFlag & { workspaceId: string }>;
  targeting?: Array<Omit<FlagTargeting, "updatedAt">>;
  rollouts?: Array<
    Omit<NewRolloutVersion, "baseVersion"> & {
      workspaceId: string;
      flagKey: string;
      environmentKey: string;
      createdBy: string;
    }
  >;
}

/**
 * In-memory store used until the PostgreSQL schema lands.
 *
 * Every read and write takes a workspace id, and lookups never fall back to
 * another workspace, so a flag key that exists in two workspaces resolves to
 * two independent records.
 */
export class MemoryStore {
  private readonly workspaces = new Map<string, Workspace>();
  private readonly memberships: Membership[] = [];
  private readonly environments: Environment[] = [];
  private readonly flags: Flag[] = [];
  /** Rules per flag and environment, keyed by `workspace/flag/environment`. */
  private readonly targeting = new Map<string, { rules: TargetingRule[]; updatedAt: string }>();
  /** Rollout versions per flag and environment, oldest first, same key as targeting. */
  private readonly rolloutVersions = new Map<string, RolloutVersion[]>();
  /** Current rollout state and its transition history, same key as targeting. */
  private readonly rolloutProgress = new Map<
    string,
    { state: RolloutState; history: RolloutTransition[] }
  >();
  /** Stored telemetry per flag and environment, same key as targeting. */
  private readonly telemetry = new Map<
    string,
    { byId: Map<string, TelemetryEvent>; sorted: TelemetryEvent[] | null }
  >();
  /** Latest cohort metrics per flag and environment, same key as targeting. */
  private readonly metrics = new Map<string, StoredMetrics>();
  /** Saved release-gate policies, same key as targeting. */
  private readonly gatePolicies = new Map<
    string,
    { policy: GatePolicy; updatedAt: string; updatedBy: string }
  >();
  /** Rollback proposals, oldest first, same key as targeting. */
  private readonly rollbackProposals = new Map<string, RollbackProposal[]>();
  /** Audit entries per workspace, oldest first. Never edited or removed. */
  private readonly auditLog = new Map<string, AuditEntry[]>();
  private sequence = 0;

  constructor(private readonly now: () => Date = () => new Date()) {}

  static fromSeed(seed: StoreSeed, now?: () => Date): MemoryStore {
    const store = new MemoryStore(now);
    for (const workspace of seed.workspaces) store.addWorkspace(workspace);
    for (const membership of seed.memberships) store.addMembership(membership);
    for (const { workspaceId, ...input } of seed.environments ?? []) {
      store.createEnvironment(workspaceId, input);
    }
    for (const { workspaceId, ...input } of seed.flags ?? []) {
      store.createFlag(workspaceId, input);
    }
    for (const { workspaceId, flagKey, environmentKey, rules } of seed.targeting ?? []) {
      store.setTargeting(workspaceId, flagKey, environmentKey, rules);
    }
    for (const rollout of seed.rollouts ?? []) {
      const { workspaceId, flagKey, environmentKey, createdBy, ...plan } = rollout;
      const baseVersion = store.listRolloutVersions(workspaceId, flagKey, environmentKey).length;
      store.createRolloutVersion(
        workspaceId,
        flagKey,
        environmentKey,
        { ...plan, baseVersion },
        createdBy,
      );
    }
    return store;
  }

  addWorkspace(workspace: Workspace): void {
    if (this.workspaces.has(workspace.id)) {
      throw new Error(`Workspace ${workspace.id} already exists`);
    }
    this.workspaces.set(workspace.id, { ...workspace });
  }

  addMembership(membership: Membership): void {
    if (!this.workspaces.has(membership.workspaceId)) {
      throw new Error(`Workspace ${membership.workspaceId} does not exist`);
    }
    if (this.getMembership(membership.workspaceId, membership.userId)) {
      throw new Error(`User ${membership.userId} is already a member of ${membership.workspaceId}`);
    }
    this.memberships.push({ ...membership });
  }

  getWorkspace(workspaceId: string): Workspace | undefined {
    const workspace = this.workspaces.get(workspaceId);
    return workspace && { ...workspace };
  }

  getMembership(workspaceId: string, userId: string): Membership | undefined {
    const membership = this.memberships.find(
      (m) => m.workspaceId === workspaceId && m.userId === userId,
    );
    return membership && { ...membership };
  }

  listEnvironments(workspaceId: string): Environment[] {
    return this.environments
      .filter((e) => e.workspaceId === workspaceId)
      .map((e) => ({ ...e }));
  }

  createEnvironment(workspaceId: string, input: NewEnvironment): Environment {
    this.requireWorkspace(workspaceId);
    if (this.environments.some((e) => e.workspaceId === workspaceId && e.key === input.key)) {
      throw new ApiError(409, "CONFLICT", `Environment "${input.key}" already exists`);
    }
    const environment: Environment = {
      id: this.nextId("env"),
      workspaceId,
      key: input.key,
      name: input.name,
      createdAt: this.now().toISOString(),
    };
    this.environments.push(environment);
    return { ...environment };
  }

  listFlags(workspaceId: string): Flag[] {
    return this.flags.filter((f) => f.workspaceId === workspaceId).map((f) => ({ ...f }));
  }

  getFlag(workspaceId: string, key: string): Flag | undefined {
    const flag = this.findFlag(workspaceId, key);
    return flag && { ...flag };
  }

  createFlag(workspaceId: string, input: NewFlag): Flag {
    this.requireWorkspace(workspaceId);
    if (this.findFlag(workspaceId, input.key)) {
      throw new ApiError(409, "CONFLICT", `Flag "${input.key}" already exists`);
    }
    const timestamp = this.now().toISOString();
    const flag: Flag = {
      id: this.nextId("flag"),
      workspaceId,
      key: input.key,
      description: input.description ?? "",
      type: "boolean",
      // New flags are off unless the caller says otherwise.
      defaultValue: input.defaultValue ?? false,
      // The key is a stable starting salt; owners can rotate it later.
      salt: input.key,
      archived: false,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.flags.push(flag);
    return { ...flag };
  }

  updateFlag(workspaceId: string, key: string, patch: FlagPatch): Flag {
    const flag = this.findFlag(workspaceId, key);
    if (!flag) throw new ApiError(404, "NOT_FOUND", `Flag "${key}" not found`);
    if (patch.description !== undefined) flag.description = patch.description;
    if (patch.defaultValue !== undefined) flag.defaultValue = patch.defaultValue;
    if (patch.salt !== undefined) flag.salt = patch.salt;
    if (patch.archived !== undefined) flag.archived = patch.archived;
    flag.updatedAt = this.now().toISOString();
    return { ...flag };
  }

  /**
   * Targeting for one flag in one environment. A flag with no saved rules has
   * an empty list, so every identity gets the flag's default.
   */
  getTargeting(workspaceId: string, flagKey: string, environmentKey: string): FlagTargeting {
    this.requireFlagAndEnvironment(workspaceId, flagKey, environmentKey);
    const saved = this.targeting.get(targetingKey(workspaceId, flagKey, environmentKey));
    return {
      workspaceId,
      flagKey,
      environmentKey,
      rules: cloneRules(saved?.rules ?? []),
      updatedAt: saved?.updatedAt ?? null,
    };
  }

  /** Replaces the whole ordered rule list, so reordering is a single write. */
  setTargeting(
    workspaceId: string,
    flagKey: string,
    environmentKey: string,
    rules: readonly TargetingRule[],
  ): FlagTargeting {
    const flag = this.requireFlagAndEnvironment(workspaceId, flagKey, environmentKey);
    if (flag.archived) {
      throw new ApiError(409, "CONFLICT", `Flag "${flagKey}" is archived`);
    }
    const updatedAt = this.now().toISOString();
    this.targeting.set(targetingKey(workspaceId, flagKey, environmentKey), {
      rules: cloneRules(rules),
      updatedAt,
    });
    return { workspaceId, flagKey, environmentKey, rules: cloneRules(rules), updatedAt };
  }

  /**
   * Flag settings plus that environment's rules, for the evaluator. An unknown
   * flag gives `undefined` so evaluation can answer FLAG_NOT_FOUND; an unknown
   * environment is a request error.
   */
  getFlagConfig(
    workspaceId: string,
    flagKey: string,
    environmentKey: string,
  ): FlagConfig | undefined {
    this.requireEnvironment(workspaceId, environmentKey);
    const flag = this.findFlag(workspaceId, flagKey);
    if (!flag) return undefined;
    const saved = this.targeting.get(targetingKey(workspaceId, flagKey, environmentKey));
    return {
      key: flag.key,
      type: flag.type,
      defaultValue: flag.defaultValue,
      salt: flag.salt,
      archived: flag.archived,
      rules: cloneRules(saved?.rules ?? []),
    };
  }

  /** Every rollout version for one flag in one environment, oldest first. */
  listRolloutVersions(
    workspaceId: string,
    flagKey: string,
    environmentKey: string,
  ): RolloutVersion[] {
    this.requireFlagAndEnvironment(workspaceId, flagKey, environmentKey);
    const versions = this.rolloutVersions.get(targetingKey(workspaceId, flagKey, environmentKey));
    return (versions ?? []).map(cloneRolloutVersion);
  }

  getRolloutVersion(
    workspaceId: string,
    flagKey: string,
    environmentKey: string,
    version: number,
  ): RolloutVersion | undefined {
    const found = this.listRolloutVersions(workspaceId, flagKey, environmentKey).find(
      (v) => v.version === version,
    );
    return found && cloneRolloutVersion(found);
  }

  /**
   * Appends the next version. Versions are never edited or removed; the
   * `baseVersion` check stops two authors from silently overwriting each
   * other's plan.
   */
  createRolloutVersion(
    workspaceId: string,
    flagKey: string,
    environmentKey: string,
    input: NewRolloutVersion,
    createdBy: string,
  ): RolloutVersion {
    const flag = this.requireFlagAndEnvironment(workspaceId, flagKey, environmentKey);
    if (flag.archived) {
      throw new ApiError(409, "CONFLICT", `Flag "${flagKey}" is archived`);
    }
    const key = targetingKey(workspaceId, flagKey, environmentKey);
    const versions = this.rolloutVersions.get(key) ?? [];
    const latest = versions.length;
    if (input.baseVersion !== latest) {
      throw new ApiError(
        409,
        "CONFLICT",
        `Rollout is at version ${latest}, not ${input.baseVersion}; reload and try again`,
      );
    }
    const created: RolloutVersion = {
      workspaceId,
      flagKey,
      environmentKey,
      version: latest + 1,
      serve: input.serve,
      stages: input.stages.map((stage) => ({ percentage: stage.percentage })),
      salt: flag.salt,
      note: input.note ?? "",
      createdBy,
      createdAt: this.now().toISOString(),
    };
    versions.push(created);
    this.rolloutVersions.set(key, versions);
    const stages = created.stages.map((stage) => `${stage.percentage} %`).join(" → ");
    this.appendAudit({
      workspaceId,
      flagKey,
      environmentKey,
      action: "rollout.version_created",
      outcome: "applied",
      actor: createdBy,
      summary: `Created rollout version ${created.version}: serve ${created.serve} at ${stages}`,
      details: {
        version: created.version,
        serve: created.serve,
        stageCount: created.stages.length,
        note: created.note,
      },
    });
    return cloneRolloutVersion(created);
  }

  /** Where the rollout stands, plus every transition so far, oldest first. */
  getRolloutProgress(
    workspaceId: string,
    flagKey: string,
    environmentKey: string,
  ): { state: RolloutState; history: RolloutTransition[] } {
    this.requireFlagAndEnvironment(workspaceId, flagKey, environmentKey);
    const saved = this.rolloutProgress.get(targetingKey(workspaceId, flagKey, environmentKey));
    return {
      state: { ...(saved?.state ?? INITIAL_STATE) },
      history: (saved?.history ?? []).map(cloneTransition),
    };
  }

  /**
   * Moves the rollout one step. A stale `baseSequence` is a conflict; a move
   * the state machine does not allow is an invalid transition. Neither
   * changes anything.
   */
  transitionRollout(
    workspaceId: string,
    flagKey: string,
    environmentKey: string,
    input: NewTransition,
    actor: string,
    proposalId?: string,
  ): { state: RolloutState; transition: RolloutTransition } {
    const flag = this.requireFlagAndEnvironment(workspaceId, flagKey, environmentKey);
    const key = targetingKey(workspaceId, flagKey, environmentKey);
    const saved = this.rolloutProgress.get(key) ?? { state: INITIAL_STATE, history: [] };
    if (input.baseSequence !== saved.state.sequence) {
      throw new ApiError(
        409,
        "CONFLICT",
        `Rollout is at transition ${saved.state.sequence}, not ${input.baseSequence}; reload and try again`,
      );
    }
    const result = applyTransition(saved.state, input.action, {
      versions: this.rolloutVersions.get(key) ?? [],
      flagArchived: flag.archived,
    });
    if (!result.ok) {
      throw new ApiError(409, "INVALID_TRANSITION", `Cannot ${input.action}: ${result.problem}`);
    }
    // Only `advance` widens exposure beyond what the current stage already
    // serves, so only it has to clear the release gates. Pausing and rolling
    // back must always work, and `start`/`resume` go back to a stage that was
    // already allowed (or the first, which is what produces the evidence).
    let gate: GateEvaluation | undefined;
    if (input.action === "advance") {
      gate = this.evaluateReleaseGates(workspaceId, flagKey, environmentKey).evaluation;
      if (gate.verdict !== "pass") {
        this.appendAudit({
          workspaceId,
          flagKey,
          environmentKey,
          action: "rollout.transitioned",
          outcome: "denied",
          denialCode: "GATE_BLOCKED",
          actor,
          summary: `Advance from ${describeState(saved.state)} blocked by the release gate (${gate.verdict})`,
          details: {
            transitionAction: "advance",
            baseSequence: input.baseSequence,
            gateVerdict: gate.verdict,
            breached: gate.breached.join(",") || null,
            metricsDigest: gate.sourceDigest,
          },
        });
        throw new ApiError(409, "GATE_BLOCKED", `Cannot advance: ${describeBlock(gate)}`, {
          gate,
        });
      }
    }
    const transition: RolloutTransition = {
      sequence: result.state.sequence,
      action: input.action,
      from: { ...saved.state },
      to: { ...result.state },
      reason: input.reason ?? "",
      actor,
      at: this.now().toISOString(),
      ...(gate && { gate }),
      ...(proposalId !== undefined && { proposalId }),
    };
    this.rolloutProgress.set(key, {
      state: result.state,
      history: [...saved.history, transition],
    });
    // Any move makes pending rollback simulations stale. An approval marks its
    // own proposal approved right after this.
    const outdated: string[] = [];
    for (const proposal of this.rollbackProposals.get(key) ?? []) {
      if (proposal.status === "pending" && proposal.id !== proposalId) {
        proposal.status = "outdated";
        proposal.outdatedBySequence = transition.sequence;
        outdated.push(proposal.id);
      }
    }
    this.appendAudit({
      workspaceId,
      flagKey,
      environmentKey,
      action: "rollout.transitioned",
      outcome: "applied",
      actor,
      summary: `${input.action.replace("_", " ")}: ${describeState(transition.from)} → ${describeState(transition.to)}`,
      details: {
        transitionAction: input.action,
        transitionSequence: transition.sequence,
        reason: transition.reason || null,
        gateVerdict: gate?.verdict ?? null,
        metricsDigest: gate?.sourceDigest ?? null,
        proposalId: proposalId ?? null,
        outdatedProposals: outdated.join(",") || null,
      },
    });
    return { state: { ...result.state }, transition: cloneTransition(transition) };
  }

  /** Rollback proposals for one flag in one environment, newest first. */
  listRollbackProposals(
    workspaceId: string,
    flagKey: string,
    environmentKey: string,
  ): RollbackProposal[] {
    this.requireFlagAndEnvironment(workspaceId, flagKey, environmentKey);
    const proposals = this.rollbackProposals.get(targetingKey(workspaceId, flagKey, environmentKey));
    return (proposals ?? []).map((p) => structuredClone(p)).reverse();
  }

  getRollbackProposal(
    workspaceId: string,
    flagKey: string,
    environmentKey: string,
    proposalId: string,
  ): RollbackProposal {
    return structuredClone(
      this.findRollbackProposal(workspaceId, flagKey, environmentKey, proposalId),
    );
  }

  /**
   * Records a proposal to roll back, with a dry run of what approving it would
   * do. Only one proposal can be pending at a time, so reviewers never have
   * to choose between two simulations of the same move.
   */
  proposeRollback(
    workspaceId: string,
    flagKey: string,
    environmentKey: string,
    input: NewRollbackProposal,
    actor: string,
  ): RollbackProposal {
    const flag = this.requireFlagAndEnvironment(workspaceId, flagKey, environmentKey);
    const key = targetingKey(workspaceId, flagKey, environmentKey);
    const state = this.rolloutProgress.get(key)?.state ?? INITIAL_STATE;
    if (input.baseSequence !== state.sequence) {
      throw new ApiError(
        409,
        "CONFLICT",
        `Rollout is at transition ${state.sequence}, not ${input.baseSequence}; reload and try again`,
      );
    }
    const proposals = this.rollbackProposals.get(key) ?? [];
    const pending = proposals.find((p) => p.status === "pending");
    if (pending) {
      throw new ApiError(409, "CONFLICT", `Rollback proposal ${pending.id} is already pending`, {
        proposalId: pending.id,
      });
    }
    const result = simulateRollback({
      state,
      context: { versions: this.rolloutVersions.get(key) ?? [], flagArchived: flag.archived },
      flagDefault: flag.defaultValue,
      metrics: this.metrics.get(key)?.metrics ?? null,
      gate: this.evaluateReleaseGates(workspaceId, flagKey, environmentKey).evaluation,
    });
    if (!result.ok) {
      throw new ApiError(409, "INVALID_TRANSITION", `Cannot propose a rollback: ${result.problem}`);
    }
    const proposal: RollbackProposal = {
      id: this.nextId("rbp"),
      workspaceId,
      flagKey,
      environmentKey,
      status: "pending",
      reason: input.reason,
      proposedBy: actor,
      proposedAt: this.now().toISOString(),
      baseSequence: state.sequence,
      simulation: result.simulation,
      decision: null,
      outdatedBySequence: null,
    };
    proposals.push(proposal);
    this.rollbackProposals.set(key, proposals);
    this.appendAudit({
      workspaceId,
      flagKey,
      environmentKey,
      action: "rollback.proposed",
      outcome: "applied",
      actor,
      summary: `Proposed rollback ${proposal.id} from ${describeState(state)}`,
      details: {
        proposalId: proposal.id,
        baseSequence: state.sequence,
        reason: input.reason,
        gateVerdict: result.simulation.gate.verdict,
        metricsDigest: result.simulation.observed?.sourceDigest ?? null,
      },
    });
    return structuredClone(proposal);
  }

  /**
   * Approves or rejects a pending proposal. Approval applies the simulated
   * `roll_back` as the approver, with the proposal linked in the history.
   */
  decideRollbackProposal(
    workspaceId: string,
    flagKey: string,
    environmentKey: string,
    proposalId: string,
    input: RollbackDecisionInput,
    actor: string,
  ): { proposal: RollbackProposal; state: RolloutState } {
    const proposal = this.findRollbackProposal(workspaceId, flagKey, environmentKey, proposalId);
    const check = checkDecision(proposal, input.decision, actor);
    const action = input.decision === "approve" ? "rollback.approved" : "rollback.rejected";
    if (!check.ok) {
      const code = check.status === 403 ? "FORBIDDEN" : "PROPOSAL_NOT_PENDING";
      this.appendAudit({
        workspaceId,
        flagKey,
        environmentKey,
        action,
        outcome: "denied",
        denialCode: code,
        actor,
        summary: `Could not ${input.decision} rollback ${proposal.id}: ${check.problem}`,
        details: { proposalId: proposal.id, proposalStatus: proposal.status },
      });
      throw check.status === 403
        ? new ApiError(403, "FORBIDDEN", check.problem)
        : new ApiError(409, "PROPOSAL_NOT_PENDING", check.problem, { status: proposal.status });
    }
    const note = input.note ?? "";
    let transitionSequence: number | null = null;
    if (input.decision === "approve") {
      const { transition } = this.transitionRollout(
        workspaceId,
        flagKey,
        environmentKey,
        {
          action: "roll_back",
          baseSequence: proposal.baseSequence,
          reason: `Approved rollback proposal ${proposal.id}: ${proposal.reason}`,
        },
        actor,
        proposal.id,
      );
      transitionSequence = transition.sequence;
      proposal.outdatedBySequence = null;
    }
    proposal.status = input.decision === "approve" ? "approved" : "rejected";
    proposal.decision = {
      decision: input.decision,
      by: actor,
      at: this.now().toISOString(),
      note,
      transitionSequence,
    };
    this.appendAudit({
      workspaceId,
      flagKey,
      environmentKey,
      action,
      outcome: "applied",
      actor,
      summary:
        input.decision === "approve"
          ? `Approved rollback ${proposal.id} proposed by ${proposal.proposedBy}`
          : proposal.proposedBy === actor
            ? `Withdrew rollback ${proposal.id}`
            : `Rejected rollback ${proposal.id} proposed by ${proposal.proposedBy}`,
      details: {
        proposalId: proposal.id,
        proposedBy: proposal.proposedBy,
        note: note || null,
        transitionSequence,
      },
    });
    return {
      proposal: structuredClone(proposal),
      state: this.getRolloutProgress(workspaceId, flagKey, environmentKey).state,
    };
  }

  /**
   * Stores a batch of events for one flag in one environment.
   *
   * Events are handled in order and independently: invalid ones are listed in
   * `rejected` without stopping the rest. An event id that is already stored
   * with the same content counts as a duplicate and changes nothing, so a
   * sender can retry a whole batch, or replay a fixture, as often as it likes.
   * The same id with different content is rejected rather than overwriting
   * what was recorded first. Archived flags still take telemetry, since
   * services may keep reporting while a flag is wound down.
   */
  ingestTelemetry(
    workspaceId: string,
    flagKey: string,
    environmentKey: string,
    events: readonly TelemetryEventInput[],
  ): IngestResult {
    this.requireFlagAndEnvironment(workspaceId, flagKey, environmentKey);
    const key = targetingKey(workspaceId, flagKey, environmentKey);
    const bucket = this.telemetry.get(key) ?? { byId: new Map(), sorted: null };
    const now = this.now();
    const result: IngestResult = {
      received: events.length,
      accepted: 0,
      duplicates: 0,
      rejected: [],
    };
    events.forEach((input, index) => {
      const problems = eventProblems(input, now);
      if (problems.length > 0) {
        result.rejected.push({
          index,
          eventId: input.eventId,
          code: "INVALID_EVENT",
          message: problems.join("; "),
        });
        return;
      }
      const event = normaliseEvent({ workspaceId, flagKey, environmentKey }, input, now);
      const existing = bucket.byId.get(event.eventId);
      if (existing) {
        if (existing.fingerprint === event.fingerprint) {
          result.duplicates += 1;
        } else {
          result.rejected.push({
            index,
            eventId: event.eventId,
            code: "CONFLICTING_DUPLICATE",
            message: `Event "${event.eventId}" was already recorded with different content`,
          });
        }
        return;
      }
      bucket.byId.set(event.eventId, event);
      bucket.sorted = null;
      result.accepted += 1;
    });
    this.telemetry.set(key, bucket);
    return result;
  }

  /**
   * Stored events, oldest `occurredAt` first. The cursor is the position of
   * the last event returned, so late events that land earlier in the order
   * never make a page repeat or skip anything already listed after it.
   */
  listTelemetry(
    workspaceId: string,
    flagKey: string,
    environmentKey: string,
    options: { after?: string; limit: number },
  ): TelemetryPage {
    this.requireFlagAndEnvironment(workspaceId, flagKey, environmentKey);
    const position = options.after === undefined ? undefined : decodeCursor(options.after);
    const bucket = this.telemetry.get(targetingKey(workspaceId, flagKey, environmentKey));
    if (!bucket) return { items: [], total: 0, nextCursor: null };
    bucket.sorted ??= [...bucket.byId.values()].sort(compareEvents);
    const sorted = bucket.sorted;
    let start = 0;
    if (position) {
      const index = sorted.findIndex((e) => compareEvents(e, position) > 0);
      start = index === -1 ? sorted.length : index;
    }
    const items = sorted.slice(start, start + options.limit);
    const last = items.at(-1);
    const more = start + items.length < sorted.length;
    return {
      items: items.map((e) => ({ ...e })),
      total: sorted.length,
      nextCursor: more && last ? encodeCursor(last) : null,
    };
  }

  /**
   * Replaces the cohort metrics for one flag in one environment.
   *
   * Telemetry is never deleted, so a report built from fewer events than the
   * stored one comes from an older read and is refused rather than letting a
   * slow worker roll the numbers back.
   */
  putCohortMetrics(
    workspaceId: string,
    flagKey: string,
    environmentKey: string,
    metrics: CohortMetrics,
    computedBy: string,
  ): StoredMetrics {
    this.requireFlagAndEnvironment(workspaceId, flagKey, environmentKey);
    const key = targetingKey(workspaceId, flagKey, environmentKey);
    const current = this.metrics.get(key);
    if (current && metrics.eventCount < current.metrics.eventCount) {
      throw new ApiError(
        409,
        "STALE_METRICS",
        `Stored metrics cover ${current.metrics.eventCount} events; this report covers ${metrics.eventCount}`,
      );
    }
    const stored: StoredMetrics = {
      workspaceId,
      flagKey,
      environmentKey,
      metrics: structuredClone(metrics),
      computedAt: this.now().toISOString(),
      computedBy,
    };
    this.metrics.set(key, stored);
    return structuredClone(stored);
  }

  getCohortMetrics(workspaceId: string, flagKey: string, environmentKey: string): StoredMetrics {
    this.requireFlagAndEnvironment(workspaceId, flagKey, environmentKey);
    const stored = this.metrics.get(targetingKey(workspaceId, flagKey, environmentKey));
    if (!stored) throw new ApiError(404, "NOT_FOUND", "No metrics have been computed yet");
    return structuredClone(stored);
  }

  /** The saved release-gate policy, or the default when none was saved. */
  getGatePolicy(workspaceId: string, flagKey: string, environmentKey: string): StoredGatePolicy {
    this.requireFlagAndEnvironment(workspaceId, flagKey, environmentKey);
    const saved = this.gatePolicies.get(targetingKey(workspaceId, flagKey, environmentKey));
    return {
      workspaceId,
      flagKey,
      environmentKey,
      policy: { ...(saved?.policy ?? DEFAULT_GATE_POLICY) },
      source: saved ? "custom" : "default",
      updatedAt: saved?.updatedAt ?? null,
      updatedBy: saved?.updatedBy ?? null,
    };
  }

  /** Replaces the whole policy; the caller validates it first. */
  setGatePolicy(
    workspaceId: string,
    flagKey: string,
    environmentKey: string,
    policy: GatePolicy,
    updatedBy: string,
  ): StoredGatePolicy {
    const flag = this.requireFlagAndEnvironment(workspaceId, flagKey, environmentKey);
    if (flag.archived) {
      throw new ApiError(409, "CONFLICT", `Flag "${flagKey}" is archived`);
    }
    const key = targetingKey(workspaceId, flagKey, environmentKey);
    const before = this.gatePolicies.get(key)?.policy ?? DEFAULT_GATE_POLICY;
    this.gatePolicies.set(key, {
      policy: { ...policy },
      updatedAt: this.now().toISOString(),
      updatedBy,
    });
    const changed = (Object.keys(policy) as Array<keyof GatePolicy>).filter(
      (field) => policy[field] !== before[field],
    );
    const details: AuditEntry["details"] = { changedFields: changed.join(",") || null };
    for (const field of changed) {
      details[`${field}.before`] = before[field];
      details[`${field}.after`] = policy[field];
    }
    this.appendAudit({
      workspaceId,
      flagKey,
      environmentKey,
      action: "rollout.gates_updated",
      outcome: "applied",
      actor: updatedBy,
      summary:
        changed.length === 0
          ? "Saved the release-gate policy unchanged"
          : `Changed release gates: ${changed.join(", ")}`,
      details,
    });
    return this.getGatePolicy(workspaceId, flagKey, environmentKey);
  }

  /** Judges the latest cohort metrics against the gate policy. */
  evaluateReleaseGates(workspaceId: string, flagKey: string, environmentKey: string): GateReport {
    const policy = this.getGatePolicy(workspaceId, flagKey, environmentKey);
    const stored = this.metrics.get(targetingKey(workspaceId, flagKey, environmentKey));
    return {
      workspaceId,
      flagKey,
      environmentKey,
      policy,
      evaluation: evaluateGates(stored?.metrics ?? null, policy.policy),
      metricsComputedAt: stored?.computedAt ?? null,
      evaluatedAt: this.now().toISOString(),
    };
  }

  /**
   * Records a refused attempt made before the store was reached, e.g. a role
   * without the permission. Skipped when the flag or environment does not
   * exist, so typos never fill the log.
   */
  recordDeniedAttempt(entry: Omit<NewAuditEntry, "outcome">): AuditEntry | null {
    const flag = this.findFlag(entry.workspaceId, entry.flagKey);
    const environment = this.environments.some(
      (e) => e.workspaceId === entry.workspaceId && e.key === entry.environmentKey,
    );
    if (!flag || !environment) return null;
    return structuredClone(this.appendAudit({ ...entry, outcome: "denied" }));
  }

  /** Audit entries for one workspace, newest first. */
  listAuditEntries(workspaceId: string, filter: AuditFilter): AuditPage {
    this.requireWorkspace(workspaceId);
    const page = pageAuditEntries(this.auditLog.get(workspaceId) ?? [], filter);
    return { items: page.items.map((e) => structuredClone(e)), nextBefore: page.nextBefore };
  }

  private appendAudit(input: NewAuditEntry): AuditEntry {
    const entries = this.auditLog.get(input.workspaceId) ?? [];
    const entry: AuditEntry = {
      sequence: entries.length + 1,
      workspaceId: input.workspaceId,
      flagKey: input.flagKey,
      environmentKey: input.environmentKey,
      action: input.action,
      outcome: input.outcome,
      actor: input.actor,
      at: this.now().toISOString(),
      summary: input.summary,
      denialCode: input.denialCode ?? null,
      details: { ...input.details },
    };
    entries.push(entry);
    this.auditLog.set(input.workspaceId, entries);
    return entry;
  }

  private requireEnvironment(workspaceId: string, environmentKey: string): void {
    const environment = this.environments.find(
      (e) => e.workspaceId === workspaceId && e.key === environmentKey,
    );
    if (!environment) {
      throw new ApiError(404, "NOT_FOUND", `Environment "${environmentKey}" not found`);
    }
  }

  private requireFlagAndEnvironment(
    workspaceId: string,
    flagKey: string,
    environmentKey: string,
  ): Flag {
    const flag = this.findFlag(workspaceId, flagKey);
    if (!flag) throw new ApiError(404, "NOT_FOUND", `Flag "${flagKey}" not found`);
    this.requireEnvironment(workspaceId, environmentKey);
    return flag;
  }

  private findRollbackProposal(
    workspaceId: string,
    flagKey: string,
    environmentKey: string,
    proposalId: string,
  ): RollbackProposal {
    this.requireFlagAndEnvironment(workspaceId, flagKey, environmentKey);
    const proposal = this.rollbackProposals
      .get(targetingKey(workspaceId, flagKey, environmentKey))
      ?.find((p) => p.id === proposalId);
    if (!proposal) {
      throw new ApiError(404, "NOT_FOUND", `Rollback proposal "${proposalId}" not found`);
    }
    return proposal;
  }

  private findFlag(workspaceId: string, key: string): Flag | undefined {
    return this.flags.find((f) => f.workspaceId === workspaceId && f.key === key);
  }

  private requireWorkspace(workspaceId: string): void {
    if (!this.workspaces.has(workspaceId)) {
      throw new ApiError(404, "NOT_FOUND", "Workspace not found");
    }
  }

  private nextId(prefix: string): string {
    this.sequence += 1;
    return `${prefix}_${this.sequence}`;
  }
}

function targetingKey(workspaceId: string, flagKey: string, environmentKey: string): string {
  return `${workspaceId}/${flagKey}/${environmentKey}`;
}

function encodeCursor(event: EventPosition): string {
  return Buffer.from(JSON.stringify([event.occurredAt, event.eventId])).toString("base64url");
}

function decodeCursor(cursor: string): EventPosition {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    parsed = undefined;
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 2 ||
    typeof parsed[0] !== "string" ||
    typeof parsed[1] !== "string"
  ) {
    throw new ApiError(400, "VALIDATION_FAILED", "Invalid cursor");
  }
  return { occurredAt: parsed[0], eventId: parsed[1] };
}

function cloneRules(rules: readonly TargetingRule[]): TargetingRule[] {
  return rules.map((rule) => ({
    ...rule,
    conditions: rule.conditions.map((c) => ({ ...c, values: [...c.values] })),
    ...(rule.rollout && { rollout: { ...rule.rollout } }),
  }));
}

function cloneRolloutVersion(version: RolloutVersion): RolloutVersion {
  return { ...version, stages: version.stages.map((stage) => ({ ...stage })) };
}

function cloneTransition(transition: RolloutTransition): RolloutTransition {
  return {
    ...transition,
    from: { ...transition.from },
    to: { ...transition.to },
    ...(transition.gate && { gate: structuredClone(transition.gate) }),
  };
}
