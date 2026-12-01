import type { Cohort, CohortMetrics, CohortStats } from "@rolloutlab/metrics";

/**
 * Turns a cohort-metrics report into per-window trend series for the release
 * dashboard. Pure: the chart component only draws what this returns.
 */

export type TrendMetric = "errorRate" | "p95LatencyMs";

export const TREND_COHORTS: readonly Cohort[] = ["treatment", "control"];

export interface TrendPoint {
  /** Window start, UTC ISO. */
  start: string;
  /** `null` when the cohort had no requests (or no latency) in that window. */
  value: number | null;
  /** Requests behind the value, so a reader can judge how much it says. */
  requests: number;
}

export interface TrendSeries {
  metric: TrendMetric;
  windowMinutes: number;
  /** Every window start in the report, oldest first, shared by both cohorts. */
  windows: string[];
  cohorts: Record<Cohort, TrendPoint[]>;
}

function valueOf(stats: CohortStats, metric: TrendMetric): number | null {
  if (metric === "errorRate") return stats.errorRate;
  return stats.latency?.p95Ms ?? null;
}

export function buildTrendSeries(metrics: CohortMetrics, metric: TrendMetric): TrendSeries {
  const cohorts = { treatment: [], control: [] } as Record<Cohort, TrendPoint[]>;
  for (const window of metrics.windows) {
    for (const cohort of TREND_COHORTS) {
      const stats = window.cohorts[cohort];
      cohorts[cohort].push({
        start: window.start,
        value: valueOf(stats, metric),
        requests: stats.requests,
      });
    }
  }
  return {
    metric,
    windowMinutes: metrics.windowMinutes,
    windows: metrics.windows.map((w) => w.start),
    cohorts,
  };
}

/**
 * Largest value the y-axis has to show: the data and the limit line, rounded
 * up to a readable step. Never 0, so an all-zero series still gets an axis.
 */
export function niceMax(values: readonly (number | null | undefined)[], metric: TrendMetric): number {
  let max = 0;
  for (const v of values) if (typeof v === "number" && v > max) max = v;
  if (metric === "errorRate") {
    // Steps of 1 percentage point, at least 2 %.
    return Math.max(0.02, Math.ceil((max * 1.1) / 0.01 - 1e-9) * 0.01);
  }
  const step = max <= 200 ? 25 : max <= 1000 ? 100 : 500;
  return Math.max(step * 2, Math.ceil((max * 1.1) / step - 1e-9) * step);
}

export interface PlotPoint {
  x: number;
  y: number;
  point: TrendPoint;
}

/**
 * Pixel positions inside a plot of `width` × `height`. Missing values split
 * the line into segments, so a quiet window is shown as a gap rather than a
 * made-up value.
 */
export function plotSegments(
  points: readonly TrendPoint[],
  yMax: number,
  width: number,
  height: number,
): PlotPoint[][] {
  const segments: PlotPoint[][] = [];
  let current: PlotPoint[] = [];
  const step = points.length > 1 ? width / (points.length - 1) : 0;
  points.forEach((point, index) => {
    if (point.value === null) {
      if (current.length > 0) segments.push(current);
      current = [];
      return;
    }
    const x = points.length > 1 ? index * step : width / 2;
    const y = height - (Math.min(point.value, yMax) / yMax) * height;
    current.push({ x: round(x), y: round(y), point });
  });
  if (current.length > 0) segments.push(current);
  return segments;
}

/**
 * Moves end-of-line labels apart so none is closer than `gap` to another,
 * keeping their order. `null` (no label) is passed through.
 */
export function separateLabels(ys: readonly (number | null)[], gap: number): (number | null)[] {
  const order = ys
    .map((y, index) => ({ y, index }))
    .filter((e): e is { y: number; index: number } => e.y !== null)
    .sort((a, b) => a.y - b.y || a.index - b.index);
  const out: (number | null)[] = [...ys];
  for (let i = 1; i < order.length; i += 1) {
    const prev = order[i - 1]!;
    const cur = order[i]!;
    if (cur.y - prev.y < gap) cur.y = prev.y + gap;
  }
  // Spread a pushed group evenly around its original centre.
  if (order.length > 1) {
    const shift =
      (order.reduce((sum, e) => sum + (ys[e.index] as number), 0) -
        order.reduce((sum, e) => sum + e.y, 0)) /
      order.length;
    for (const e of order) out[e.index] = round(e.y + shift);
  }
  return out;
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

export function formatTrendValue(value: number | null, metric: TrendMetric): string {
  if (value === null) return "no data";
  if (metric === "errorRate") return `${Number((value * 100).toFixed(2))} %`;
  return `${Math.round(value)} ms`;
}

/** `HH:MM` in UTC; the dashboard labels every time as UTC. */
export function formatWindowTime(iso: string): string {
  return iso.slice(11, 16);
}
