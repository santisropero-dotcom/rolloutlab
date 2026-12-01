import type { FastifyInstance } from "fastify";
import { gatePolicyProblems, type GatePolicy } from "@rolloutlab/metrics";
import { authorize } from "../auth.js";
import { PROPOSAL_DECISIONS } from "../domain/rollback-proposals.js";
import { ACTIONS_NEEDING_REASON, TRANSITION_ACTIONS } from "../domain/rollout-state.js";
import {
  MAX_NOTE_LENGTH,
  MAX_STAGES,
  stageProblems,
  type NewRolloutVersion,
} from "../domain/rollouts.js";
import { ApiError } from "../errors.js";
import type {
  MemoryStore,
  NewRollbackProposal,
  NewTransition,
  RollbackDecisionInput,
} from "../store.js";

const rolloutParams = {
  type: "object",
  required: ["workspaceId", "flagKey", "environmentKey"],
  properties: {
    workspaceId: { type: "string", minLength: 1 },
    flagKey: { type: "string", minLength: 1 },
    environmentKey: { type: "string", minLength: 1 },
  },
} as const;

const versionParams = {
  type: "object",
  required: [...rolloutParams.required, "version"],
  properties: {
    ...rolloutParams.properties,
    version: { type: "integer", minimum: 1 },
  },
} as const;

const newVersionBody = {
  type: "object",
  required: ["serve", "stages", "baseVersion"],
  additionalProperties: false,
  properties: {
    serve: { type: "boolean" },
    stages: {
      type: "array",
      minItems: 1,
      maxItems: MAX_STAGES,
      items: {
        type: "object",
        required: ["percentage"],
        additionalProperties: false,
        properties: { percentage: { type: "number" } },
      },
    },
    note: { type: "string", maxLength: MAX_NOTE_LENGTH },
    baseVersion: { type: "integer", minimum: 0 },
  },
} as const;

const transitionBody = {
  type: "object",
  required: ["action", "baseSequence"],
  additionalProperties: false,
  properties: {
    action: { type: "string", enum: [...TRANSITION_ACTIONS] },
    baseSequence: { type: "integer", minimum: 0 },
    reason: { type: "string", maxLength: MAX_NOTE_LENGTH },
  },
} as const;

const proposalParams = {
  type: "object",
  required: [...rolloutParams.required, "proposalId"],
  properties: {
    ...rolloutParams.properties,
    proposalId: { type: "string", minLength: 1, maxLength: 100 },
  },
} as const;

const proposalBody = {
  type: "object",
  required: ["baseSequence", "reason"],
  additionalProperties: false,
  properties: {
    baseSequence: { type: "integer", minimum: 0 },
    reason: { type: "string", maxLength: MAX_NOTE_LENGTH },
  },
} as const;

const decisionBody = {
  type: "object",
  required: ["decision"],
  additionalProperties: false,
  properties: {
    decision: { type: "string", enum: [...PROPOSAL_DECISIONS] },
    note: { type: "string", maxLength: MAX_NOTE_LENGTH },
  },
} as const;

interface RolloutParams {
  workspaceId: string;
  flagKey: string;
  environmentKey: string;
}

interface VersionParams extends RolloutParams {
  version: number;
}

interface ProposalParams extends RolloutParams {
  proposalId: string;
}

export function registerRolloutRoutes(app: FastifyInstance, store: MemoryStore): void {
  const path = "/workspaces/:workspaceId/flags/:flagKey/environments/:environmentKey/rollout";

  app.get<{ Params: RolloutParams }>(
    `${path}/versions`,
    { schema: { params: rolloutParams } },
    async (request) => {
      const { workspaceId, flagKey, environmentKey } = request.params;
      authorize(store, request, workspaceId, "workspace:read");
      const items = store.listRolloutVersions(workspaceId, flagKey, environmentKey);
      return { items, latestVersion: items.length };
    },
  );

  app.get<{ Params: VersionParams }>(
    `${path}/versions/:version`,
    { schema: { params: versionParams } },
    async (request) => {
      const { workspaceId, flagKey, environmentKey, version } = request.params;
      authorize(store, request, workspaceId, "workspace:read");
      const found = store.getRolloutVersion(workspaceId, flagKey, environmentKey, version);
      if (!found) {
        throw new ApiError(404, "NOT_FOUND", `Rollout version ${version} not found`);
      }
      return found;
    },
  );

  app.post<{ Params: RolloutParams; Body: NewRolloutVersion }>(
    `${path}/versions`,
    { schema: { params: rolloutParams, body: newVersionBody } },
    async (request, reply) => {
      const { workspaceId, flagKey, environmentKey } = request.params;
      const membership = authorize(store, request, workspaceId, "flags:write");
      const problems = stageProblems(request.body.stages);
      if (problems.length > 0) {
        throw new ApiError(400, "VALIDATION_FAILED", problems.join("; "));
      }
      const created = store.createRolloutVersion(
        workspaceId,
        flagKey,
        environmentKey,
        request.body,
        membership.userId,
      );
      return reply.code(201).send(created);
    },
  );

  app.get<{ Params: RolloutParams }>(
    path,
    { schema: { params: rolloutParams } },
    async (request) => {
      const { workspaceId, flagKey, environmentKey } = request.params;
      authorize(store, request, workspaceId, "workspace:read");
      return store.getRolloutProgress(workspaceId, flagKey, environmentKey);
    },
  );

  app.post<{ Params: RolloutParams; Body: NewTransition }>(
    `${path}/transitions`,
    { schema: { params: rolloutParams, body: transitionBody } },
    async (request) => {
      const { workspaceId, flagKey, environmentKey } = request.params;
      const membership = authorize(store, request, workspaceId, "flags:write");
      const reason = request.body.reason?.trim() ?? "";
      if (ACTIONS_NEEDING_REASON.includes(request.body.action) && reason === "") {
        throw new ApiError(
          400,
          "VALIDATION_FAILED",
          `A reason is required to ${request.body.action.replace("_", " ")}`,
        );
      }
      return store.transitionRollout(
        workspaceId,
        flagKey,
        environmentKey,
        { ...request.body, reason },
        membership.userId,
      );
    },
  );

  app.get<{ Params: RolloutParams }>(
    `${path}/gates`,
    { schema: { params: rolloutParams } },
    async (request) => {
      const { workspaceId, flagKey, environmentKey } = request.params;
      authorize(store, request, workspaceId, "workspace:read");
      return store.getGatePolicy(workspaceId, flagKey, environmentKey);
    },
  );

  // No body schema: Fastify's Ajv would coerce "0.02" into a number, and a
  // gate limit should be exactly what the author typed. `gatePolicyProblems`
  // checks every field instead.
  app.put<{ Params: RolloutParams; Body: unknown }>(
    `${path}/gates`,
    { schema: { params: rolloutParams } },
    async (request) => {
      const { workspaceId, flagKey, environmentKey } = request.params;
      const membership = authorize(store, request, workspaceId, "flags:write");
      const problems = gatePolicyProblems(request.body);
      if (problems.length > 0) {
        throw new ApiError(400, "VALIDATION_FAILED", problems.join("; "));
      }
      return store.setGatePolicy(
        workspaceId,
        flagKey,
        environmentKey,
        request.body as GatePolicy,
        membership.userId,
      );
    },
  );

  app.get<{ Params: RolloutParams }>(
    `${path}/gates/evaluation`,
    { schema: { params: rolloutParams } },
    async (request) => {
      const { workspaceId, flagKey, environmentKey } = request.params;
      authorize(store, request, workspaceId, "workspace:read");
      return store.evaluateReleaseGates(workspaceId, flagKey, environmentKey);
    },
  );

  app.get<{ Params: RolloutParams }>(
    `${path}/rollback-proposals`,
    { schema: { params: rolloutParams } },
    async (request) => {
      const { workspaceId, flagKey, environmentKey } = request.params;
      authorize(store, request, workspaceId, "workspace:read");
      return { items: store.listRollbackProposals(workspaceId, flagKey, environmentKey) };
    },
  );

  app.get<{ Params: ProposalParams }>(
    `${path}/rollback-proposals/:proposalId`,
    { schema: { params: proposalParams } },
    async (request) => {
      const { workspaceId, flagKey, environmentKey, proposalId } = request.params;
      authorize(store, request, workspaceId, "workspace:read");
      return store.getRollbackProposal(workspaceId, flagKey, environmentKey, proposalId);
    },
  );

  app.post<{ Params: RolloutParams; Body: NewRollbackProposal }>(
    `${path}/rollback-proposals`,
    { schema: { params: rolloutParams, body: proposalBody } },
    async (request, reply) => {
      const { workspaceId, flagKey, environmentKey } = request.params;
      const membership = authorize(store, request, workspaceId, "rollback:propose");
      const reason = request.body.reason.trim();
      if (reason === "") {
        throw new ApiError(400, "VALIDATION_FAILED", "A reason is required to propose a rollback");
      }
      const proposal = store.proposeRollback(
        workspaceId,
        flagKey,
        environmentKey,
        { baseSequence: request.body.baseSequence, reason },
        membership.userId,
      );
      return reply.code(201).send(proposal);
    },
  );

  app.post<{ Params: ProposalParams; Body: RollbackDecisionInput }>(
    `${path}/rollback-proposals/:proposalId/decision`,
    { schema: { params: proposalParams, body: decisionBody } },
    async (request) => {
      const { workspaceId, flagKey, environmentKey, proposalId } = request.params;
      const membership = authorize(store, request, workspaceId, "rollback:approve");
      const note = request.body.note?.trim() ?? "";
      if (request.body.decision === "reject" && note === "") {
        throw new ApiError(400, "VALIDATION_FAILED", "A note is required to reject a proposal");
      }
      return store.decideRollbackProposal(
        workspaceId,
        flagKey,
        environmentKey,
        proposalId,
        { decision: request.body.decision, note },
        membership.userId,
      );
    },
  );
}
