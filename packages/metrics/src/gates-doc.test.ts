import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEFAULT_GATE_POLICY, GATE_RULES, type GatePolicy } from "./gates.js";

/**
 * Keeps the rule table in `docs/release-gates.md` equal to the code, so the
 * documented defaults can't drift from the ones the API applies.
 */

const DOC = fileURLToPath(new URL("../../../docs/release-gates.md", import.meta.url));

const FIELD_BY_RULE: Record<(typeof GATE_RULES)[number], keyof GatePolicy> = {
  min_subjects: "minSubjectsPerCohort",
  min_requests: "minRequestsPerCohort",
  max_error_rate: "maxErrorRate",
  max_error_rate_increase: "maxErrorRateIncrease",
  max_p95_latency: "maxP95LatencyMs",
  max_p95_latency_increase: "maxP95LatencyIncreaseMs",
};

interface DocRow {
  rule: string;
  field: string;
  defaultValue: string;
}

function documentedRules(): DocRow[] {
  const text = readFileSync(DOC, "utf8");
  const match = /<!-- gate-rules:start -->\n([\s\S]*?)<!-- gate-rules:end -->/.exec(text);
  if (!match?.[1]) throw new Error("gate-rules table markers not found in docs/release-gates.md");
  return match[1]
    .trim()
    .split("\n")
    .slice(2) // header and separator
    .map((line) => {
      const cells = line.split("|").slice(1, -1).map((cell) => cell.trim().replace(/`/g, ""));
      return { rule: cells[0] ?? "", field: cells[1] ?? "", defaultValue: cells[2] ?? "" };
    });
}

function shown(value: number | null): string {
  return value === null ? "off" : String(value);
}

describe("docs/release-gates.md", () => {
  it("lists every gate rule once, in rule order", () => {
    expect(documentedRules().map((row) => row.rule)).toEqual([...GATE_RULES]);
  });

  it("names the policy field of each rule", () => {
    for (const row of documentedRules()) {
      expect(row.field).toBe(FIELD_BY_RULE[row.rule as keyof typeof FIELD_BY_RULE]);
    }
  });

  it("shows the default policy the API applies", () => {
    for (const row of documentedRules()) {
      const field = FIELD_BY_RULE[row.rule as keyof typeof FIELD_BY_RULE];
      expect(row.defaultValue, row.rule).toBe(shown(DEFAULT_GATE_POLICY[field]));
    }
    expect(Object.keys(DEFAULT_GATE_POLICY).sort()).toEqual(Object.values(FIELD_BY_RULE).sort());
  });
});
