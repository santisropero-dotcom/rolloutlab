# Cache invalidation

RolloutLab keeps few caches on purpose. This page lists every place where a
copy of flag configuration, telemetry or rollout state can be older than the
source, what makes it refresh, and what stops an old copy from doing harm.

## Summary

| Copy | Where | Refreshed when | Guard against stale writes |
|---|---|---|---|
| Flag snapshot in the storefront | `apps/web/lib/flag-client.ts` | Every page request re-reads the snapshot file | Broken file → empty snapshot → code defaults |
| Evaluator flag map | `RolloutLabLocalProvider` | `updateSnapshot()` swaps it atomically | Running evaluations finish on the old map |
| Worker's last published digest | `apps/worker/src/aggregation-job.ts` | Each run recomputes from all events | API refuses fewer events: `409 STALE_METRICS` |
| Worker's event read | `apps/worker/src/api-client.ts` | Re-read while `total` moves during paging | Digest covers exactly what was read |
| Rollout state in a client | Dashboard, API callers | Next read | `baseSequence` → `409` on a stale move |
| Pending rollback proposal | API | Any transition marks it `outdated` | Deciding it → `409 PROPOSAL_NOT_PENDING` |
| Release dashboard page | `apps/web/app/releases/…` | Every request (`force-dynamic`, `no-store`) | Read-only |

There is no shared cache server: the API keeps its data in one process, and
nothing in the request path uses Redis yet.

## Flag snapshots

The storefront evaluates flags in its own process from a snapshot file
(`ROLLOUTLAB_FLAG_SNAPSHOT`, default `apps/web/flags/development.json`), so a
page never waits on the API for a flag.

- **Refresh.** `loadStorefrontFlags()` reads and validates the file on every
  request and passes it to `provider.updateSnapshot()`. There is no TTL to
  tune: a changed file applies on the next page load, without a restart.
- **Change events.** `updateSnapshot()` compares each flag's configuration and
  emits `PROVIDER_CONFIGURATION_CHANGED` with the keys of the flags that were
  added, removed or edited — only when something changed. Handlers can drop
  anything they derived from those flags.
- **Atomic swap.** The provider replaces its flag map in one assignment.
  Evaluations already running finish on the old map; none sees half of each.
- **Failure is safe.** A missing, oversized (> 1 MB), malformed or invalid
  snapshot becomes an empty snapshot. Every flag then resolves to its default
  in code with `FLAG_NOT_FOUND`, and the storefront shows the problems. A
  broken file can switch features off, never on.
- **Cost.** Reading a small file per request is cheap next to rendering a
  page; evaluation itself is microseconds (see `packages/evaluator/README.md`).

**Not built yet:** the API does not publish snapshots. The snapshot file is
written by hand or by deployment tooling, and rollout stages, targeting rules
changed through the API and rollbacks do not reach the storefront file on
their own. Until a snapshot endpoint exists, treat the file as the deployed
configuration and the API as the decision record.

Bucketing doesn't depend on any cache: whether an identity falls inside a
percentage comes from the flag's salt and the identity, so every process with
the same snapshot gives the same answer, and widening a percentage keeps
everyone who was already in.

## Telemetry and metrics

Metrics are derived data, rebuilt instead of patched:

- **Full recompute.** Every worker run reads all events for a target and
  aggregates them from scratch, so a missed or repeated event can't leave
  running totals off. The result carries a `sourceDigest` of its inputs.
- **Skip when unchanged.** The worker remembers `windowMinutes:sourceDigest`
  per target and skips the publish when it matches. The memory is per process:
  after a restart the first run publishes again, which is harmless.
- **Consistent reads.** Paging follows `occurredAt`, so an event that lands
  behind the cursor during a read would be missed. When the reported `total`
  changes while paging, the worker reads again (bounded attempts).
- **No rollback by a slow worker.** Events are never deleted, so a report built
  from fewer events than the stored one comes from an older read. The API
  refuses it with `409 STALE_METRICS` and keeps the newer report.
- **Redelivery is idempotent.** Repeated or overlapping telemetry deliveries
  store each event once; a different payload under an existing id is refused
  (`CONFLICTING_DUPLICATE`), so it can't change the metrics after the fact.

## Rollout decisions

Anything a person decides on is checked against the current state, not the
state they last saw:

- **Transitions** carry `baseSequence`, the history position the client read.
  If another transition happened since, the move is refused with `409` and
  "reload and try again".
- **Gate verdicts** are never stored and reused: `advance` judges the metrics
  stored at that moment (see [release gates](release-gates.md)).
- **Rollback proposals** record the sequence they were made at. Any transition
  marks pending proposals `outdated`; approving or rejecting one afterwards is
  refused with `409 PROPOSAL_NOT_PENDING`.
- **Started rollouts are pinned** to the version they started with. Publishing
  a new version never moves a rollout already under way.

## Web pages

The release dashboard and the storefront are rendered per request
(`dynamic = "force-dynamic"`); the dashboard fetches the API with
`cache: "no-store"`, and `/health` answers with `cache-control: no-store`.
Metrics and gate verdicts change as telemetry lands, so a cached dashboard
could show a canary as healthy after its gate started failing.

## Checklist for new caches

Before adding a cache, write down:

1. What it copies, and the one place that owns the source.
2. What event refreshes it, and how long it may be stale at most.
3. What happens when it is stale: a decision or write made from it must be
   checked against the source (sequence, version or digest), not trusted.
4. What happens when it is empty or broken: fall back to the safe default
   (feature off, gate blocked), never to "allowed".
