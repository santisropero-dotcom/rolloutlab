import type { FlagConfig } from "./evaluation.js";
import type { FlagSnapshot } from "./snapshot.js";
import type { EvaluationContext, TargetingRule } from "./targeting.js";

/**
 * Helpers for measuring how long one flag evaluation takes. Used by the
 * latency test (a loose budget that catches regressions) and by
 * `pnpm --filter @rolloutlab/evaluator bench`, which prints the numbers.
 * Not part of the package's public entry points.
 */

export interface LatencyStats {
  samples: number;
  /** All values in microseconds. */
  meanUs: number;
  p50Us: number;
  p95Us: number;
  p99Us: number;
  maxUs: number;
}

export interface MeasureOptions {
  iterations: number;
  /** Untimed calls first, so the JIT has settled. */
  warmup?: number;
}

/** Nearest-rank percentile of values sorted ascending. */
function percentile(sorted: readonly number[], p: number): number {
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1] ?? Number.NaN;
}

function round(us: number): number {
  return Math.round(us * 100) / 100;
}

export function summarise(durationsNs: readonly bigint[]): LatencyStats {
  if (durationsNs.length === 0) throw new RangeError("No samples to summarise");
  const us = durationsNs.map((ns) => Number(ns) / 1000).sort((a, b) => a - b);
  const total = us.reduce((sum, value) => sum + value, 0);
  return {
    samples: us.length,
    meanUs: round(total / us.length),
    p50Us: round(percentile(us, 50)),
    p95Us: round(percentile(us, 95)),
    p99Us: round(percentile(us, 99)),
    maxUs: round(us.at(-1) ?? Number.NaN),
  };
}

/** Times `run(i)` once per iteration; `i` lets callers vary the subject. */
export function measureSync(run: (i: number) => unknown, options: MeasureOptions): LatencyStats {
  for (let i = 0; i < (options.warmup ?? 0); i += 1) run(i);
  const durations: bigint[] = new Array(options.iterations);
  for (let i = 0; i < options.iterations; i += 1) {
    const start = process.hrtime.bigint();
    run(i);
    durations[i] = process.hrtime.bigint() - start;
  }
  return summarise(durations);
}

/** Like `measureSync`, awaiting each call before timing the next. */
export async function measureAsync(
  run: (i: number) => Promise<unknown>,
  options: MeasureOptions,
): Promise<LatencyStats> {
  for (let i = 0; i < (options.warmup ?? 0); i += 1) await run(i);
  const durations: bigint[] = new Array(options.iterations);
  for (let i = 0; i < options.iterations; i += 1) {
    const start = process.hrtime.bigint();
    await run(i);
    durations[i] = process.hrtime.bigint() - start;
  }
  return summarise(durations);
}

const COUNTRIES = [
  "AR", "BR", "CA", "CL", "DE", "ES", "FR", "GB", "IN", "IT",
  "JP", "MX", "NL", "NZ", "PE", "PL", "PT", "SE", "US", "UY",
];

/**
 * A deliberately heavy flag: nine targeting rules with long value lists that
 * a typical shopper doesn't match (paid shoppers pass the plan check and then
 * scan all 20 countries), then a 25 % rollout. Evaluating it for an
 * ordinary shopper checks every rule and hashes the subject once — the
 * slowest path the evaluator has.
 */
export function heavyFlag(key = "heavy-checkout"): FlagConfig {
  const rules: TargetingRule[] = [];
  for (let r = 0; r < 9; r += 1) {
    rules.push({
      id: `segment-${r}`,
      description: `Segment ${r}`,
      conditions: [
        { attribute: "plan", operator: "not_in", values: ["free", "trial"] },
        { attribute: "country", operator: "in", values: COUNTRIES.map((c) => `${c}-${r}`) },
        { attribute: "email", operator: "ends_with", values: [`@partner-${r}.test`] },
      ],
      serve: r % 2 === 0,
    });
  }
  rules.push({
    id: "quarter",
    description: "25 % of everyone else",
    conditions: [],
    serve: true,
    rollout: { percentage: 25 },
  });
  return { key, type: "boolean", defaultValue: false, salt: key, archived: false, rules };
}

/** A snapshot of `flags` heavy flags, as the provider would load it. */
export function heavySnapshot(flags = 200): FlagSnapshot {
  return {
    schemaVersion: 1,
    environment: "benchmark",
    flags: Array.from({ length: flags }, (_, i) => heavyFlag(`flag-${String(i).padStart(3, "0")}`)),
  };
}

/**
 * A different ordinary shopper per iteration, so bucketing is not cached.
 * Plain strings only, so it is also a valid OpenFeature context.
 */
export function shopper(i: number): Record<string, string> & EvaluationContext {
  return {
    targetingKey: `shopper-${i}`,
    email: `shopper-${i}@example.test`,
    country: COUNTRIES[i % COUNTRIES.length] ?? "US",
    plan: i % 3 === 0 ? "free" : "pro",
  };
}
