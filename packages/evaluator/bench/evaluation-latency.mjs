// Prints evaluation latency for the evaluator's slowest path, directly and
// through the OpenFeature client. Run after building the package:
//   pnpm --filter @rolloutlab/evaluator bench [iterations]
import { OpenFeature } from "@openfeature/server-sdk";
import { evaluateFlag } from "../dist/evaluation.js";
import { heavyFlag, heavySnapshot, measureAsync, measureSync, shopper } from "../dist/latency.js";
import { RolloutLabLocalProvider } from "../dist/openfeature.js";

const iterations = Number(process.argv[2] ?? 100_000);
if (!Number.isInteger(iterations) || iterations < 1) {
  console.error("iterations must be a positive whole number");
  process.exit(2);
}
const warmup = Math.min(10_000, Math.ceil(iterations / 10));

const flag = heavyFlag();
const direct = measureSync((i) => evaluateFlag(flag.key, flag, shopper(i), false), {
  iterations,
  warmup,
});

await OpenFeature.setProviderAndWait("bench", new RolloutLabLocalProvider(heavySnapshot()));
const client = OpenFeature.getClient("bench");
const sdk = await measureAsync(
  (i) => client.getBooleanDetails(`flag-${String(i % 200).padStart(3, "0")}`, false, shopper(i)),
  { iterations, warmup },
);
await OpenFeature.close();

console.log(`node ${process.version}, ${iterations} evaluations each, microseconds`);
console.table({
  "evaluateFlag (10 rules)": direct,
  "OpenFeature client (200 flags)": sdk,
});
