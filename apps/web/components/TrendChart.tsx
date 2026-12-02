import {
  TREND_COHORTS,
  formatTrendValue,
  formatWindowTime,
  niceMax,
  plotSegments,
  separateLabels,
  type PlotPoint,
  type TrendSeries,
} from "../lib/trends";

export interface TrendChartProps {
  id: string;
  title: string;
  series: TrendSeries;
  /** The gate limit for this metric, drawn as a dashed line; `null` = rule off. */
  limit: number | null;
}

const WIDTH = 560;
const HEIGHT = 180;
const PAD = { top: 12, right: 112, bottom: 26, left: 52 };
const PLOT_W = WIDTH - PAD.left - PAD.right;
const PLOT_H = HEIGHT - PAD.top - PAD.bottom;

const LABEL_GAP = 13;

const COHORT_LABEL = { treatment: "Treatment", control: "Control" } as const;

/**
 * One metric over time for both cohorts. Server-rendered SVG: each point has
 * a native tooltip, the last point of each line is labelled, and the same
 * numbers are available as a table for screen readers and copy-paste.
 */
export function TrendChart({ id, title, series, limit }: TrendChartProps) {
  const { metric, windows } = series;
  const all = TREND_COHORTS.flatMap((c) => series.cohorts[c].map((p) => p.value));
  const yMax = niceMax([...all, limit], metric);
  const ticks = [0, yMax / 2, yMax];
  const y = (v: number) => PAD.top + PLOT_H - (Math.min(v, yMax) / yMax) * PLOT_H;
  const labelEvery = Math.max(1, Math.ceil(windows.length / 6));
  const plotted = Object.fromEntries(
    TREND_COHORTS.map((c) => [c, plotSegments(series.cohorts[c], yMax, PLOT_W, PLOT_H)]),
  ) as Record<(typeof TREND_COHORTS)[number], PlotPoint[][]>;
  const endLabelY = separateLabels(
    TREND_COHORTS.map((c) => plotted[c].at(-1)?.at(-1)?.y ?? null),
    LABEL_GAP,
  );

  return (
    <figure className="card trend" aria-labelledby={`${id}-title`}>
      <figcaption id={`${id}-title`} className="trend-title">
        {title}
      </figcaption>
      <ul className="trend-legend" aria-label="Series">
        {TREND_COHORTS.map((c) => (
          <li key={c}>
            <span className={`swatch swatch-${c}`} aria-hidden="true" />
            {COHORT_LABEL[c]}
          </li>
        ))}
        {limit !== null && (
          <li>
            <span className="swatch swatch-limit" aria-hidden="true" />
            Gate limit {formatTrendValue(limit, metric)}
          </li>
        )}
      </ul>
      {windows.length === 0 ? (
        <p className="hint">No windows yet.</p>
      ) : (
        <svg
          viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
          role="img"
          aria-label={`${title}, ${windows.length} windows of ${series.windowMinutes} minutes`}
          className="trend-svg"
        >
          {ticks.map((t) => (
            <g key={t} className="trend-grid">
              <line x1={PAD.left} x2={PAD.left + PLOT_W} y1={y(t)} y2={y(t)} />
              <text x={PAD.left - 6} y={y(t)} dy="0.32em" textAnchor="end">
                {formatTrendValue(t, metric)}
              </text>
            </g>
          ))}
          {windows.map((start, i) =>
            i % labelEvery === 0 ? (
              <text
                key={start}
                className="trend-axis"
                x={PAD.left + (windows.length > 1 ? (i * PLOT_W) / (windows.length - 1) : PLOT_W / 2)}
                y={HEIGHT - 6}
                textAnchor="middle"
              >
                {formatWindowTime(start)}
              </text>
            ) : null,
          )}
          {limit !== null && (
            <line
              className="trend-limit"
              x1={PAD.left}
              x2={PAD.left + PLOT_W}
              y1={y(limit)}
              y2={y(limit)}
            />
          )}
          {TREND_COHORTS.map((cohort, index) => {
            const segments = plotted[cohort];
            const last = segments.at(-1)?.at(-1);
            return (
              <g key={cohort} className={`trend-series trend-${cohort}`}>
                {segments.map((segment) => (
                  <polyline
                    key={segment[0]!.point.start}
                    fill="none"
                    points={segment.map((p) => `${PAD.left + p.x},${PAD.top + p.y}`).join(" ")}
                  />
                ))}
                {segments.flat().map((p) => (
                  <circle key={p.point.start} cx={PAD.left + p.x} cy={PAD.top + p.y} r={4}>
                    <title>
                      {`${COHORT_LABEL[cohort]} ${formatWindowTime(p.point.start)} UTC: ${formatTrendValue(p.point.value, metric)} (${p.point.requests} requests)`}
                    </title>
                  </circle>
                ))}
                {last && (
                  <text
                    className="trend-end-label"
                    x={PAD.left + last.x + 8}
                    y={PAD.top + (endLabelY[index] ?? last.y)}
                    dy="0.32em"
                  >
                    {`${COHORT_LABEL[cohort]} ${formatTrendValue(last.point.value, metric)}`}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      )}
      <details>
        <summary>Show as table</summary>
        <table className="trend-table">
          <thead>
            <tr>
              <th scope="col">Window (UTC)</th>
              {TREND_COHORTS.map((c) => (
                <th key={c} scope="col">
                  {COHORT_LABEL[c]}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {windows.map((start, i) => (
              <tr key={start}>
                <th scope="row">{start.slice(0, 16).replace("T", " ")}</th>
                {TREND_COHORTS.map((c) => {
                  const p = series.cohorts[c][i]!;
                  return (
                    <td key={c}>
                      {formatTrendValue(p.value, metric)} <span className="hint">({p.requests})</span>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </figure>
  );
}
