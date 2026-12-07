# Architecture

RolloutLab is a pnpm workspace with three services and two shared packages. Everything runs on synthetic data; no real accounts, payments or credentials are involved.

## Components

```mermaid
flowchart LR
  subgraph packages
    Eval["@rolloutlab/evaluator<br/>bucketing, rules, OpenFeature provider"]
    Metrics["@rolloutlab/metrics<br/>cohort aggregation, release gates"]
  end
  Web["apps/web (Next.js)<br/>storefront + release dashboard"]
  API["apps/api (Fastify)<br/>flags, rollouts, telemetry,<br/>gates, proposals, audit"]
  Worker["apps/worker<br/>metrics worker"]
  Replay["telemetry:replay<br/>synthetic fixture"]

  Web -- "storefront: local snapshot" --> Eval
  Web -- "dashboard: GET (viewer)" --> API
  Replay -- "POST telemetry/events" --> API
  Worker -- "GET telemetry/events" --> API
  Worker -- "PUT telemetry/metrics" --> API
  API --> Eval
  API --> Metrics
  Worker --> Metrics
  Web --> Metrics
```

| Part | Responsibility | State |
|---|---|---|
| `packages/evaluator` | Deterministic bucketing (`bucketing.ts`), targeting rules and typed evaluation (`evaluation.ts`), flag snapshots, the local OpenFeature provider | none |
| `packages/metrics` | `aggregateCohortMetrics` (treatment vs control per UTC window, `sourceDigest`), `evaluateGates`, report validation | none |
| `apps/api` | Workspaces and roles, flags, rules, rollout versions and the stage state machine, telemetry ingest with deduplication, metrics reports, gate policy and verdicts, rollback proposals, audit log | in memory, seeded on start |
| `apps/worker` | Reads every stored event over HTTP, aggregates, publishes the report; once (`--once`) or on an interval | which digest it last published |
| `apps/web` | Sample storefront (evaluates `new-checkout` locally from a snapshot file) and the read-only release dashboard | none (pages are rendered per request) |

PostgreSQL and Redis are in `compose.yaml` but no service uses them yet; the API's `MemoryStore` is the only store. The API and worker talk only over HTTP, so either side can be replaced without touching the other.

## Flows

### Telemetry to a release decision

```mermaid
sequenceDiagram
  participant S as Sender (replay CLI)
  participant A as API
  participant W as Metrics worker
  participant E as Editor (bob)
  participant O as Owner (alice)

  S->>A: POST telemetry/events (≤1,000 per batch)
  A-->>S: accepted / duplicates / rejected
  W->>A: GET telemetry/events (pages, re-read while total moves)
  W->>W: aggregateCohortMetrics → sourceDigest
  W->>A: PUT telemetry/metrics (409 STALE_METRICS if older)
  E->>A: POST rollout/transitions {advance}
  A->>A: evaluateGates(latest metrics, policy)
  A-->>E: 409 GATE_BLOCKED + breached rules (audited)
  E->>A: POST rollback-proposals {reason}
  A-->>E: 201 simulation (exposure, observed cohorts, gate, caveat)
  O->>A: POST rollback-proposals/:id/decision {approve}
  A->>A: roll_back as alice, proposalId in history (audited)
```

1. **Ingest.** Each event is validated on its own; an `eventId` resent with the same content is a duplicate, with different content `CONFLICTING_DUPLICATE` (the first one stays). Retries and replays therefore never change what is stored.
2. **Aggregate.** The worker turns the stored events into one report per flag and environment. The report carries a digest of its input, so two runs over the same events publish the same report.
3. **Gate.** Only `advance` is gated. The verdict is `fail` when a limit is breached, `insufficient_data` when a cohort is too small, otherwise `pass`; only `pass` lets the rollout widen ([release gates](release-gates.md)).
4. **Review.** A rollback goes through a proposal: an editor or owner proposes and sees a simulation, an owner who did not propose it approves. `roll_back` itself is never gated, so a red canary can always be stopped.
5. **Record.** Every applied decision and every refusal by the gate or by role lands in the workspace's append-only audit log.

### Flag evaluation

The storefront reads a flag snapshot (`apps/web/flags/*.json`) through the RolloutLab OpenFeature provider and evaluates in process; the API's `…/evaluate` route uses the same evaluator. A missing or invalid snapshot falls back to the code default (`false`), so a broken file can never switch a feature on. The rollout's current stage is not yet fed into evaluation or into a published snapshot — see the known gap in [cache invalidation](cache-invalidation.md).

## Trust boundaries

- **Identity** is the `x-rolloutlab-user` header naming a synthetic user. It is a stand-in for sign-in, not authentication; anything reachable from outside must put a real identity provider in front.
- **Workspaces** are isolated in every route: a non-member gets `404`, the same answer as for a workspace that does not exist.
- **Roles:** viewers read; editors change flags, send telemetry, move rollouts and propose rollbacks; only owners create environments and decide proposals, never their own.
- **The dashboard** calls the API server-side as a configured viewer (`ROLLOUTLAB_DASHBOARD_USER`), so the browser never chooses the identity.

## Decision: stable cohorts when the percentage or rules change

**Question.** How do cohort assignments stay stable when the rollout percentage or the targeting rules change?

**Decision.** An identity's cohort is a pure function: `bucket = scale(SHA-256(flagKey \n salt \n subjectKey)) ∈ [0, 10 000)`, and the identity is inside a rollout of `p` % when `bucket < p × 100`. Nothing is stored per identity.

**Consequences.**

- Raising the percentage only adds identities (everyone below the old threshold is still below the new one); lowering it only removes them. The 104 synthetic shoppers in the 10 % canary are all still in at 50 %.
- Rule edits don't move buckets: rules decide *whether* an identity reaches a rollout, the bucket decides *whether it is inside*. Reordering rules can change which rule matches, but never reshuffles who is inside a given percentage.
- Rollout versions record the `salt` they were written against and only list percentages, so moving between stages or versions never reshuffles anyone. A started rollout stays on its version.
- The salt is the one deliberate way to reshuffle a flag's cohorts (`PATCH { "salt": … }`); a rotation shows up on the next rollout version.
- The telemetry fixture uses the same bucketing, so the replayed treatment cohort is exactly the cohort the evaluator would serve.

**Alternatives not taken.** Storing an assignment per identity (needs a write on first sight and a store every evaluator can reach; stable, but costly and hard to keep consistent across servers) and `random() < p` per request (cheap, but an identity flips between cohorts and the metrics mix both experiences).

## Reproducing the demo

`pnpm e2e` builds everything and runs `e2e/src/demo-workflow.e2e.test.ts`, which starts the built API and dashboard as separate processes on free ports and drives the demo through the same entry points a reviewer would use:

| Step | Entry point | Checked |
|---|---|---|
| Seeded rollout, not started | API, dashboard | `not_started`, "No metrics yet" |
| Start the 10 % canary; advance too early | `POST …/transitions` | `insufficient_data` blocks |
| Replay 1,000 shoppers, treatment errors 6 % vs 1 % — twice | `telemetry:replay` CLI | 3,000 accepted, then 3,000 duplicates |
| Aggregate — twice | `node apps/worker/dist/index.js --once` | 3,000 events, same `sourceDigest` |
| Advance to 50 % | `POST …/transitions` | `409 GATE_BLOCKED`, `max_error_rate` + `max_error_rate_increase`, still 10 % |
| Dashboard | `GET /releases/storefront/new-checkout/production` | "Blocked", breached rules, causation note |
| Propose a rollback (viewer, then editor) | `POST …/rollback-proposals` | `403`, then `201` simulation |
| Approve (proposer, outsider, owner, owner again) | `POST …/decision` | `403`, `404`, `200`, `409` |
| Audit log | `GET /workspaces/storefront/audit` | all ten entries, refusals included |
| Dashboard | release page | "Rolled back" with the approval reason |
| Healthy canary (separate API) | replay at 1 % vs 1 %, worker, advance ×2 | `pass`, 50 %, then `completed` at 100 % |

By hand, with `pnpm dev` running:

```sh
H='-H content-type:application/json'
R=localhost:4000/workspaces/storefront/flags/new-checkout/environments/production/rollout
curl -s -X POST $R/transitions -H 'x-rolloutlab-user: bob' $H -d '{"action":"start","baseSequence":0}'
pnpm --filter @rolloutlab/api telemetry:replay --percentage 10 --treatment-error-rate 0.06 --control-error-rate 0.01
pnpm --filter @rolloutlab/worker metrics:once
curl -s -X POST $R/transitions -H 'x-rolloutlab-user: bob' $H -d '{"action":"advance","baseSequence":1}'   # 409 GATE_BLOCKED
curl -s -X POST $R/rollback-proposals -H 'x-rolloutlab-user: bob' $H -d '{"baseSequence":1,"reason":"Canary errors at 6 %"}'
curl -s -X POST $R/rollback-proposals/<id>/decision -H 'x-rolloutlab-user: alice' $H -d '{"decision":"approve","note":"Error budget spent"}'
```

Then open <http://localhost:3000/releases> for the dashboard.

## Limits

- Data lives in memory and is lost on restart; there is no database yet.
- Metrics cover all telemetry for a flag and environment, not only the current stage.
- The API doesn't publish flag snapshots, so the storefront doesn't follow rollout stages yet.
- The guardrail compares cohorts over the same period. It shows that treatment did worse, not that the flag caused it; the dashboard and every rollback simulation say so.
