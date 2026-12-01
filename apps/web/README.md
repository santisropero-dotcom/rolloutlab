# @rolloutlab/web — sample storefront and release dashboard

A small Next.js shop used to try out flags and rollouts. Products, prices, shoppers and emails are synthetic.

## Flags

The page resolves `new-checkout` on every request through the local OpenFeature provider (`@rolloutlab/evaluator/openfeature`), so no network call is made per evaluation. Below the cart, a panel shows the value, the reason (`TARGETING_MATCH`, `SPLIT`, `DEFAULT`, `DISABLED`, `ERROR`), the deciding rule and the environment, in one plain sentence.

- **Snapshot:** `flags/development.json`, or the file in `ROLLOUTLAB_FLAG_SNAPSHOT`. It is re-read on each request, so edits apply on the next page load.
- **Shopper:** `?shopper=<id>&email=<email>` (or the form in the panel). Without a valid id the page uses `shopper-0001`; an invalid email is ignored.
- **Bundled rules:** emails ending in `@rolloutlab.test` get the new checkout (`internal-staff`); everyone else is in a 10% rollout (`ten-percent`). `shopper-0013` is inside it, `shopper-0001` is not.
- **Failures:** a missing, oversized or invalid snapshot keeps every flag at its default in code (off), and the panel lists the problems.

## Release dashboard

`/releases/<workspace>/<flag>/<environment>` (and `/releases`, which opens `storefront/new-checkout/production`) shows, server-rendered on each request:

- **Rollout:** status, exposure percentage, version and stage from `GET …/rollout`.
- **Release gates:** the verdict from `GET …/rollout/gates/evaluation` (pass, blocked, or waiting for data) and every rule with its message, worst first.
- **Metric trends:** error rate and p95 latency per time window for the treatment and control cohorts, from `GET …/telemetry/metrics`, with the gate limit as a dashed line. Windows without traffic are gaps, not zeros. Each point has a tooltip, and "Show as table" lists the same numbers.
- **Decision history:** every rollout transition from `GET …/rollout`, newest first: what changed (status, version, stage, exposure), who did it, when, and the reason given. When the rollout is paused or rolled back, the decision that stopped it is repeated at the top. Advances show the gate verdict that let them through (event count, metrics digest, each rule); blocked advance attempts are refused by the API and are not recorded.

The page reads from the API with `ROLLOUTLAB_API_URL` (default `http://localhost:4000`) as `ROLLOUTLAB_DASHBOARD_USER` (default `carol`, a viewer in the demo seed). It never writes. To fill it locally: start the API, run `pnpm --filter @rolloutlab/api telemetry:replay`, then `pnpm --filter @rolloutlab/worker metrics:once`.
