import { OpenFeature } from "@openfeature/server-sdk";
import { afterAll, describe, expect, it } from "vitest";
import { evaluateFlag } from "./evaluation.js";
import { heavyFlag, heavySnapshot, measureAsync, measureSync, shopper, summarise } from "./latency.js";
import { RolloutLabLocalProvider } from "./openfeature.js";
import { parseFlagSnapshot } from "./snapshot.js";

// Budgets are loose on purpose: a laptop does the slow path in a few
// microseconds, and CI machines are noisy. They exist to catch a change that
// makes evaluation orders of magnitude slower (a network call, a per-call
// snapshot copy), not to benchmark. `pnpm --filter @rolloutlab/evaluator
// bench` prints the real numbers.
const DIRECT_P99_BUDGET_US = 1_000;
const SDK_P99_BUDGET_US = 5_000;

describe("summarise", () => {
  it("reports nearest-rank percentiles in microseconds", () => {
    const ns = Array.from({ length: 100 }, (_, i) => BigInt((i + 1) * 1000));
    expect(summarise(ns)).toEqual({
      samples: 100,
      meanUs: 50.5,
      p50Us: 50,
      p95Us: 95,
      p99Us: 99,
      maxUs: 100,
    });
  });

  it("refuses an empty sample", () => {
    expect(() => summarise([])).toThrow(RangeError);
  });
});

describe("heavy benchmark flag", () => {
  it("is a valid snapshot flag that sends ordinary shoppers through every rule", () => {
    const parsed = parseFlagSnapshot(heavySnapshot(3));
    expect(parsed.ok).toBe(true);
    const flag = heavyFlag();
    const reasons = new Set<string>();
    for (let i = 0; i < 400; i += 1) {
      const result = evaluateFlag(flag.key, flag, shopper(i), false);
      expect(result.errorCode).toBeUndefined();
      reasons.add(result.ruleId ?? result.reason);
    }
    // Nobody matches a segment; about a quarter land in the rollout.
    expect(reasons).toEqual(new Set(["quarter", "DEFAULT"]));
  });
});

describe("evaluation latency", () => {
  afterAll(async () => {
    await OpenFeature.clearProviders();
  });

  it("evaluates the slowest path well inside the budget", () => {
    const flag = heavyFlag();
    const stats = measureSync((i) => evaluateFlag(flag.key, flag, shopper(i), false), {
      iterations: 20_000,
      warmup: 2_000,
    });
    expect(stats.samples).toBe(20_000);
    expect(stats.p99Us).toBeLessThan(DIRECT_P99_BUDGET_US);
  });

  it("stays inside the budget through the OpenFeature client with 200 flags loaded", async () => {
    await OpenFeature.setProviderAndWait("latency", new RolloutLabLocalProvider(heavySnapshot()));
    const client = OpenFeature.getClient("latency");
    const stats = await measureAsync(
      (i) => client.getBooleanDetails(`flag-${String(i % 200).padStart(3, "0")}`, false, shopper(i)),
      { iterations: 10_000, warmup: 1_000 },
    );
    expect(stats.p99Us).toBeLessThan(SDK_P99_BUDGET_US);
  });
});
