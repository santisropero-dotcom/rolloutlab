import { describe, expect, it } from "vitest";
import { describeState, pageAuditEntries, type AuditEntry } from "./audit.js";

function entry(sequence: number, overrides: Partial<AuditEntry> = {}): AuditEntry {
  return {
    sequence,
    workspaceId: "storefront",
    flagKey: "new-checkout",
    environmentKey: "production",
    action: "rollout.transitioned",
    outcome: "applied",
    actor: "bob",
    at: "2026-01-12T10:00:00.000Z",
    summary: `entry ${sequence}`,
    denialCode: null,
    details: {},
    ...overrides,
  };
}

const log = [
  entry(1, { action: "rollout.version_created" }),
  entry(2),
  entry(3, { outcome: "denied", actor: "carol", denialCode: "FORBIDDEN" }),
  entry(4, { environmentKey: "staging" }),
  entry(5, { action: "rollback.proposed" }),
];

describe("pageAuditEntries", () => {
  it("lists newest first", () => {
    const page = pageAuditEntries(log, { limit: 10 });
    expect(page.items.map((e) => e.sequence)).toEqual([5, 4, 3, 2, 1]);
    expect(page.nextBefore).toBeNull();
  });

  it("pages with nextBefore without repeating or skipping", () => {
    const first = pageAuditEntries(log, { limit: 2 });
    expect(first.items.map((e) => e.sequence)).toEqual([5, 4]);
    expect(first.nextBefore).toBe(4);
    const second = pageAuditEntries(log, { limit: 2, before: 4 });
    expect(second.items.map((e) => e.sequence)).toEqual([3, 2]);
    const third = pageAuditEntries(log, { limit: 2, before: second.nextBefore! });
    expect(third.items.map((e) => e.sequence)).toEqual([1]);
    expect(third.nextBefore).toBeNull();
  });

  it("gives no next page when the last page is exactly full", () => {
    expect(pageAuditEntries(log, { limit: 5 }).nextBefore).toBeNull();
  });

  it("filters before paging", () => {
    const page = pageAuditEntries(log, {
      limit: 1,
      action: "rollout.transitioned",
      environmentKey: "production",
    });
    expect(page.items.map((e) => e.sequence)).toEqual([3]);
    expect(page.nextBefore).toBe(3);
    expect(pageAuditEntries(log, { limit: 10, outcome: "denied" }).items).toHaveLength(1);
    expect(pageAuditEntries(log, { limit: 10, actor: "carol" }).items[0]?.sequence).toBe(3);
    expect(pageAuditEntries(log, { limit: 10, flagKey: "other" }).items).toEqual([]);
  });
});

describe("describeState", () => {
  it("names the status, version, stage and exposure", () => {
    expect(
      describeState({ status: "running", version: 2, stageIndex: 1, percentage: 25 }),
    ).toBe("running v2 stage 2 (25 %)");
    expect(
      describeState({ status: "rolled_back", version: 2, stageIndex: null, percentage: 0 }),
    ).toBe("rolled_back v2 (0 %)");
    expect(
      describeState({ status: "not_started", version: null, stageIndex: null, percentage: 0 }),
    ).toBe("not_started");
  });
});
