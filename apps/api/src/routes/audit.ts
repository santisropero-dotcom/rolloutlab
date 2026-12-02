import type { FastifyInstance } from "fastify";
import { authorize } from "../auth.js";
import {
  AUDIT_ACTIONS,
  AUDIT_OUTCOMES,
  DEFAULT_AUDIT_PAGE_SIZE,
  MAX_AUDIT_PAGE_SIZE,
  type AuditAction,
  type AuditOutcome,
} from "../domain/audit.js";
import type { MemoryStore } from "../store.js";

const params = {
  type: "object",
  required: ["workspaceId"],
  properties: { workspaceId: { type: "string", minLength: 1 } },
} as const;

const query = {
  type: "object",
  additionalProperties: false,
  properties: {
    flagKey: { type: "string", minLength: 1, maxLength: 63 },
    environmentKey: { type: "string", minLength: 1, maxLength: 63 },
    action: { type: "string", enum: [...AUDIT_ACTIONS] },
    outcome: { type: "string", enum: [...AUDIT_OUTCOMES] },
    actor: { type: "string", minLength: 1, maxLength: 100 },
    before: { type: "integer", minimum: 1 },
    limit: {
      type: "integer",
      minimum: 1,
      maximum: MAX_AUDIT_PAGE_SIZE,
      default: DEFAULT_AUDIT_PAGE_SIZE,
    },
  },
} as const;

interface AuditQuery {
  flagKey?: string;
  environmentKey?: string;
  action?: AuditAction;
  outcome?: AuditOutcome;
  actor?: string;
  before?: number;
  limit: number;
}

export function registerAuditRoutes(app: FastifyInstance, store: MemoryStore): void {
  app.get<{ Params: { workspaceId: string }; Querystring: AuditQuery }>(
    "/workspaces/:workspaceId/audit",
    { schema: { params, querystring: query } },
    async (request) => {
      const { workspaceId } = request.params;
      authorize(store, request, workspaceId, "audit:read");
      return store.listAuditEntries(workspaceId, request.query);
    },
  );
}
