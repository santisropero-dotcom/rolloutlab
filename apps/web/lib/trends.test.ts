import { aggregateCohortMetrics, type MetricsEvent } from "@rolloutlab/metrics";
import { describe, expect, it } from "vitest";
import {
  buildTrendSeries,
  formatTrendValue,
  formatWindowTime,
  niceMax,
  plotSegments,
  separateLabels,
  type TrendPoint,
} from "./trends";

function event(
  id: number,
  minute: number,
  value: boolean,
  outcome: "success" | "error",
  latencyMs: number | null = 100,
): MetricsEvent {
  return {
    eventId: `evt-${id}`,
    subjectKey: `shopper-${id % 7}`,
    value,
    outcome,
    latencyMs,
    occurredAt: new Date(Date.UTC(2026, 10, 30, 12, minute)).toISOString(),
  };
}

// Window 12:00: treatment 1/4 errors, control 0/2.
// Window 12:15: control only (no treatment traffic).
// Window 12:30: treatment 2/2 errors, control 1/4; one control event without latency.
const events: MetricsEvent[] = [
  event(1, 1, true, "error", 300),
  event(2, 2, true, "success", 120),
  event(3, 3, true, "success", 110),
  event(4, 4, true, "success", 100),
  event(5, 5, false, "success", 90),
  event(6, 6, false, "success", 95),
  event(7, 20, false, "success", 80),
  event(8, 31, true, "error", 400),
  event(9, 32, true, "error", 500),
  event(10, 33, false, "error", 100),
  event(11, 34, false, "success", null),
  event(12, 35, false, "success", 90),
  event(13, 36, false, "success", 85),
];

describe("buildTrendSeries", () => {
  const metrics = aggregateCohortMetrics(events, { windowMinutes: 15 });

  it("lists one point per window and cohort, oldest first", () => {
    const series = buildTrendSeries(metrics, "errorRate");
    expect(series.windows.map(formatWindowTime)).toEqual(["12:00", "12:15", "12:30"]);
    expect(series.windowMinutes).toBe(15);
    expect(series.cohorts.treatment.map((p) => p.value)).toEqual([0.25, null, 1]);
    expect(series.cohorts.control.map((p) => p.value)).toEqual([0, 0, 0.25]);
    expect(series.cohorts.treatment.map((p) => p.requests)).toEqual([4, 0, 2]);
  });

  it("uses the window p95 for latency and leaves empty windows without a value", () => {
    const series = buildTrendSeries(metrics, "p95LatencyMs");
    expect(series.cohorts.treatment.map((p) => p.value)).toEqual([300, null, 500]);
    expect(series.cohorts.control.map((p) => p.value)).toEqual([95, 80, 100]);
  });

  it("gives the same series whatever order the events were replayed in", () => {
    const reversed = aggregateCohortMetrics([...events].reverse(), { windowMinutes: 15 });
    expect(buildTrendSeries(reversed, "errorRate")).toEqual(buildTrendSeries(metrics, "errorRate"));
  });

  it("handles a report without events", () => {
    const series = buildTrendSeries(aggregateCohortMetrics([]), "errorRate");
    expect(series.windows).toEqual([]);
    expect(series.cohorts.treatment).toEqual([]);
  });
});

describe("niceMax", () => {
  it("rounds error rates up to whole percentage points, at least 2 %", () => {
    expect(niceMax([0, 0.004], "errorRate")).toBe(0.02);
    expect(niceMax([0.061, null, 0.01], "errorRate")).toBeCloseTo(0.07);
    expect(niceMax([0.05], "errorRate")).toBeCloseTo(0.06);
  });

  it("includes the limit line and never returns 0", () => {
    expect(niceMax([null, undefined], "p95LatencyMs")).toBe(50);
    expect(niceMax([120, 900], "p95LatencyMs")).toBe(1000);
    expect(niceMax([2400], "p95LatencyMs")).toBe(3000);
  });
});

describe("plotSegments", () => {
  const point = (value: number | null): TrendPoint => ({ start: `s${value}`, value, requests: 1 });

  it("maps values onto the plot with 0 at the bottom", () => {
    const [segment] = plotSegments([point(0), point(0.5), point(1)], 1, 200, 100);
    expect(segment!.map(({ x, y }) => [x, y])).toEqual([
      [0, 100],
      [100, 50],
      [200, 0],
    ]);
  });

  it("splits the line at missing values instead of inventing one", () => {
    const segments = plotSegments([point(1), point(null), point(2), point(3)], 4, 300, 100);
    expect(segments.map((s) => s.map((p) => p.x))).toEqual([[0], [200, 300]]);
  });

  it("centres a single window and clamps values above the axis", () => {
    const [segment] = plotSegments([point(9)], 4, 300, 100);
    expect(segment).toEqual([{ x: 150, y: 0, point: point(9) }]);
  });
});

describe("formatTrendValue", () => {
  it("formats percentages, milliseconds and gaps", () => {
    expect(formatTrendValue(0.0612, "errorRate")).toBe("6.12 %");
    expect(formatTrendValue(0, "errorRate")).toBe("0 %");
    expect(formatTrendValue(123.6, "p95LatencyMs")).toBe("124 ms");
    expect(formatTrendValue(null, "p95LatencyMs")).toBe("no data");
  });
});

describe("separateLabels", () => {
  it("leaves labels that are far enough apart where they are", () => {
    expect(separateLabels([10, 50], 13)).toEqual([10, 50]);
  });

  it("pushes close labels apart around their centre, keeping their order", () => {
    expect(separateLabels([40, 42], 13)).toEqual([34.5, 47.5]);
    expect(separateLabels([42, 40], 13)).toEqual([47.5, 34.5]);
  });

  it("passes missing labels through", () => {
    expect(separateLabels([null, 20], 13)).toEqual([null, 20]);
  });
});
