# Release gates

A release gate decides whether a running rollout may widen to its next stage.
It compares the latest cohort metrics of one flag in one environment with a
gate policy. The rules live in `packages/metrics/src/gates.ts`; the API applies
them in `apps/api/src/store.ts`.

## When the gate is checked

Only `advance` is gated, because it is the only move that serves the flag to
identities that were not exposed before.

| Action | Gated | Why |
|---|---|---|
| `start` | no | Starts at the first stage, which is what produces the evidence |
| `advance` | **yes** | Widens exposure to the next stage |
| `pause` | no | Stopping must always work |
| `resume` | no | Returns to a stage that was already allowed |
| `roll_back` | no | Stopping must always work |

The gate is evaluated at the moment of the request, from the metrics stored at
that moment. No verdict is cached: `GET …/rollout/gates/evaluation` and an
`advance` made right after it judge the same stored report and policy, so they
agree unless the worker published new metrics in between.

A blocked advance answers `409 GATE_BLOCKED`. `error.details.gate` holds the
whole evaluation (verdict, every check, breached rules, `sourceDigest`), and
the denial is written to the audit log with the breached rules and the metrics
digest. A successful advance keeps the evaluation in the rollout history, so
every widening can be traced to the exact metrics that allowed it.

## Verdicts

| Verdict | Meaning | Blocks `advance` |
|---|---|---|
| `pass` | Every enabled rule is within its limit | no |
| `fail` | At least one rule is over its limit | yes |
| `insufficient_data` | A cohort is below the minimum sample, or a value can't be measured | yes |

`fail` outranks `insufficient_data`. A quiet canary is never promoted by
default: without enough data the answer is "not yet", not "fine".

## Rules and the default policy

The default policy applies until someone saves a policy for the flag and
environment (`PUT …/rollout/gates`, roles with `flags:write`: owner, editor).
A saved policy must list every field, so it never depends on defaults that
might change later. `null` turns a limit off; at least one limit must stay on.

<!-- gate-rules:start -->
| Rule | Policy field | Default | Compares |
|---|---|---|---|
| `min_subjects` | `minSubjectsPerCohort` | 100 | Distinct subjects in the smaller cohort |
| `min_requests` | `minRequestsPerCohort` | 200 | Requests in the smaller cohort |
| `max_error_rate` | `maxErrorRate` | 0.02 | Treatment error rate (0–1) |
| `max_error_rate_increase` | `maxErrorRateIncrease` | 0.01 | Treatment − control error rate |
| `max_p95_latency` | `maxP95LatencyMs` | off | Treatment p95 latency in ms |
| `max_p95_latency_increase` | `maxP95LatencyIncreaseMs` | 100 | Treatment − control p95 latency in ms |
<!-- gate-rules:end -->

`packages/metrics/src/gates-doc.test.ts` checks this table against
`GATE_RULES` and `DEFAULT_GATE_POLICY`.

Details that matter at the edges:

- **Limits are inclusive.** An error rate exactly at `maxErrorRate` passes.
  Differences below 1e-9 are treated as float noise, not as a breach.
- **The smaller cohort decides the sample.** 5,000 treatment subjects and 99
  control subjects is `insufficient_data` under the default policy.
- **Limits are only judged with enough data.** Below the minimum sample every
  limit check reports `insufficient_data` (its message still shows the measured
  value), so a single early error can't fail a canary and a lucky first minute
  can't pass it.
- **Latency rules need latency.** Without treatment latency samples (and, for
  the increase rule, control samples too) the latency checks report
  `insufficient_data`.

## Where the metrics come from

```
telemetry events ──POST──▶ API (dedupe) ──GET──▶ worker (aggregate) ──PUT──▶ API metrics ──▶ gate
```

1. Clients send telemetry to `POST …/telemetry/events`. Events are deduplicated
   by id and content fingerprint; a resend with the same id but different
   content is refused as `CONFLICTING_DUPLICATE` and the first copy is kept.
2. The worker reads every event, recomputes the cohort metrics from scratch and
   publishes them with `PUT …/telemetry/metrics`. The report carries a
   `sourceDigest` over the events it was built from.
3. The gate judges the stored report. The same events and policy always give
   the same verdict, whatever order or how many times the events arrived
   (`apps/api/src/routes/concurrent-delivery.test.ts`).

## Changing a policy

Saving a policy takes effect on the next evaluation; nothing has to be
refreshed. The audit log records the old and new value of every limit that
changed. A policy change does not move a rollout by itself — it only changes
what the next `advance` will be judged against.

Rollback proposals are not tied to the gate verdict: an owner or editor may propose a
rollback whenever the rollout could be rolled back (one pending proposal at a
time), and the proposal shows the gate findings at the time it
was made. Any later transition marks pending proposals `outdated` (see
[cache invalidation](cache-invalidation.md#rollout-decisions)).
