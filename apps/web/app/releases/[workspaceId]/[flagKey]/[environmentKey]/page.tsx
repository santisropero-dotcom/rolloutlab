import { notFound } from "next/navigation";
import { GatePanel } from "../../../../../components/GatePanel";
import { TrendChart } from "../../../../../components/TrendChart";
import {
  ReleaseApiError,
  loadReleaseDashboard,
  parseReleaseTarget,
  type ReleaseDashboardData,
  type RolloutState,
} from "../../../../../lib/release-api";
import { buildTrendSeries } from "../../../../../lib/trends";

// Metrics and gate verdicts change as telemetry lands; never cache the page.
export const dynamic = "force-dynamic";

interface ReleasePageProps {
  params: Promise<Record<string, string>>;
}

const STATUS_LABEL: Record<RolloutState["status"], string> = {
  not_started: "Not started",
  running: "Running",
  paused: "Paused",
  completed: "Completed",
  rolled_back: "Rolled back",
};

export default async function ReleasePage({ params }: ReleasePageProps) {
  const target = parseReleaseTarget(await params);
  if (!target) notFound();

  let data: ReleaseDashboardData;
  try {
    data = await loadReleaseDashboard(target);
  } catch (error) {
    if (error instanceof ReleaseApiError && error.status === 404) notFound();
    const message = error instanceof Error ? error.message : String(error);
    return (
      <main>
        <h1>Release dashboard</h1>
        <p className="snapshot-problems" role="alert">
          Could not load the rollout from the API: {message}
        </p>
      </main>
    );
  }

  const { progress, metrics, gates } = data;
  const { state } = progress;
  const policy = gates.policy.policy;

  return (
    <main className="release">
      <header>
        <p className="hint">
          {target.workspaceId} · {target.environmentKey}
        </p>
        <h1>
          Release dashboard: <code>{target.flagKey}</code>
        </h1>
      </header>

      <section className="card" aria-labelledby="rollout-heading">
        <h2 id="rollout-heading">Rollout</h2>
        <dl className="release-stats">
          <div>
            <dt>Status</dt>
            <dd>{STATUS_LABEL[state.status]}</dd>
          </div>
          <div>
            <dt>Exposure</dt>
            <dd>{state.percentage} %</dd>
          </div>
          <div>
            <dt>Version</dt>
            <dd>{state.version ?? "—"}</dd>
          </div>
          <div>
            <dt>Stage</dt>
            <dd>{state.stageIndex === null ? "—" : state.stageIndex + 1}</dd>
          </div>
        </dl>
      </section>

      <GatePanel report={gates} />

      {metrics ? (
        <section aria-labelledby="trends-heading">
          <h2 id="trends-heading">Metric trends</h2>
          <p className="hint">
            {metrics.metrics.eventCount} events in {metrics.metrics.windowMinutes}-minute UTC
            windows, computed {metrics.computedAt}. Hover a point for its value and request count.
          </p>
          <div className="trend-grid-layout">
            <TrendChart
              id="error-rate"
              title="Error rate per window"
              series={buildTrendSeries(metrics.metrics, "errorRate")}
              limit={policy.maxErrorRate}
            />
            <TrendChart
              id="p95-latency"
              title="p95 latency per window"
              series={buildTrendSeries(metrics.metrics, "p95LatencyMs")}
              limit={policy.maxP95LatencyMs}
            />
          </div>
        </section>
      ) : (
        <section className="card">
          <h2>Metric trends</h2>
          <p>No metrics yet. Replay telemetry and run the metrics worker to fill this view.</p>
        </section>
      )}
    </main>
  );
}
