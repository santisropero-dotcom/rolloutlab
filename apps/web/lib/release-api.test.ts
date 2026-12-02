import { describe, expect, it } from "vitest";
import {
  DEFAULT_RELEASE_TARGET,
  ReleaseApiError,
  loadReleaseDashboard,
  parseReleaseTarget,
  releaseApiConfig,
  releasePath,
} from "./release-api";

const config = { apiUrl: "http://api.test", user: "carol" };
const base = "http://api.test/workspaces/storefront/flags/new-checkout/environments/production";

function fakeFetch(routes: Record<string, { status: number; body: unknown }>) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const doFetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url, headers: init?.headers as Record<string, string> });
    const route = routes[url] ?? { status: 404, body: { error: { code: "NOT_FOUND", message: "nope" } } };
    return new Response(JSON.stringify(route.body), { status: route.status });
  }) as typeof fetch;
  return { doFetch, calls };
}

const progress = {
  state: { status: "paused", version: 1, stageIndex: 0, percentage: 10, sequence: 2 },
  history: [],
};
const gates = {
  policy: { policy: {}, source: "default" },
  evaluation: { verdict: "fail", checks: [], breached: ["max_error_rate"], sourceDigest: "x", eventCount: 3 },
  metricsComputedAt: "2026-11-30T12:00:00.000Z",
  evaluatedAt: "2026-11-30T12:01:00.000Z",
};

describe("releaseApiConfig", () => {
  it("defaults to the local API and the read-only demo viewer", () => {
    expect(releaseApiConfig({})).toEqual({ apiUrl: "http://localhost:4000", user: "carol" });
  });

  it("trims the configured values and trailing slashes", () => {
    expect(
      releaseApiConfig({ ROLLOUTLAB_API_URL: " http://api:4000// ", ROLLOUTLAB_DASHBOARD_USER: " alice " }),
    ).toEqual({ apiUrl: "http://api:4000", user: "alice" });
  });
});

describe("parseReleaseTarget", () => {
  it("accepts plain keys", () => {
    expect(parseReleaseTarget({ ...DEFAULT_RELEASE_TARGET })).toEqual(DEFAULT_RELEASE_TARGET);
  });

  it.each([
    { workspaceId: "..", flagKey: "a", environmentKey: "b" },
    { workspaceId: "a/b", flagKey: "a", environmentKey: "b" },
    { workspaceId: "a", flagKey: "", environmentKey: "b" },
    { workspaceId: "a", flagKey: "b", environmentKey: undefined },
    { workspaceId: "a", flagKey: "x".repeat(65), environmentKey: "b" },
  ])("rejects %o", (params) => {
    expect(parseReleaseTarget(params)).toBeNull();
  });

  it("builds the dashboard path", () => {
    expect(releasePath(DEFAULT_RELEASE_TARGET)).toBe("/releases/storefront/new-checkout/production");
  });
});

describe("loadReleaseDashboard", () => {
  it("loads rollout, metrics and gates as the configured user", async () => {
    const metrics = { metrics: { windows: [] }, computedAt: "t", computedBy: "bob" };
    const { doFetch, calls } = fakeFetch({
      [`${base}/rollout`]: { status: 200, body: progress },
      [`${base}/telemetry/metrics`]: { status: 200, body: metrics },
      [`${base}/rollout/gates/evaluation`]: { status: 200, body: gates },
    });
    const data = await loadReleaseDashboard(DEFAULT_RELEASE_TARGET, config, doFetch);
    expect(data).toEqual({ target: DEFAULT_RELEASE_TARGET, progress, metrics, gates });
    expect(calls).toHaveLength(3);
    expect(calls.every((c) => c.headers["x-rolloutlab-user"] === "carol")).toBe(true);
  });

  it("treats missing metrics as not computed yet", async () => {
    const { doFetch } = fakeFetch({
      [`${base}/rollout`]: { status: 200, body: progress },
      [`${base}/rollout/gates/evaluation`]: { status: 200, body: gates },
    });
    const data = await loadReleaseDashboard(DEFAULT_RELEASE_TARGET, config, doFetch);
    expect(data.metrics).toBeNull();
  });

  it("reports an unknown rollout as a 404 without asking for metrics", async () => {
    const { doFetch, calls } = fakeFetch({});
    const error = await loadReleaseDashboard(DEFAULT_RELEASE_TARGET, config, doFetch).catch((e) => e);
    expect(error).toBeInstanceOf(ReleaseApiError);
    expect(error).toMatchObject({ status: 404, code: "NOT_FOUND", message: "nope" });
    expect(calls).toHaveLength(1);
  });

  it("keeps the status when the API does not answer with JSON", async () => {
    const doFetch = (async () => new Response("bad gateway", { status: 502 })) as unknown as typeof fetch;
    await expect(loadReleaseDashboard(DEFAULT_RELEASE_TARGET, config, doFetch)).rejects.toMatchObject({
      status: 502,
      message: "API answered 502",
    });
  });

  it("encodes path segments", async () => {
    const { doFetch, calls } = fakeFetch({});
    await loadReleaseDashboard(
      { workspaceId: "a b", flagKey: "f", environmentKey: "e" },
      config,
      doFetch,
    ).catch(() => undefined);
    expect(calls[0]!.url).toBe("http://api.test/workspaces/a%20b/flags/f/environments/e/rollout");
  });
});
