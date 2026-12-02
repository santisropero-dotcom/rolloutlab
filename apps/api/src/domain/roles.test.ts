import { describe, expect, it } from "vitest";
import { can, ROLES, type Permission, type Role } from "./roles.js";

describe("role permissions", () => {
  const expected: Record<Role, Record<Permission, boolean>> = {
    owner: {
      "workspace:read": true,
      "flags:write": true,
      "environments:write": true,
      "telemetry:write": true,
      "rollback:propose": true,
      "rollback:approve": true,
      "audit:read": true,
    },
    editor: {
      "workspace:read": true,
      "flags:write": true,
      "environments:write": false,
      "telemetry:write": true,
      "rollback:propose": true,
      "rollback:approve": false,
      "audit:read": true,
    },
    viewer: {
      "workspace:read": true,
      "flags:write": false,
      "environments:write": false,
      "telemetry:write": false,
      "rollback:propose": false,
      "rollback:approve": false,
      "audit:read": false,
    },
  };

  for (const role of ROLES) {
    for (const [permission, allowed] of Object.entries(expected[role])) {
      it(`${role} ${allowed ? "can" : "cannot"} ${permission}`, () => {
        expect(can(role, permission as Permission)).toBe(allowed);
      });
    }
  }
});
