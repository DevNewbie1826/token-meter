import { describe, expect, test } from "bun:test";
import { umansConnector } from "../src/providers/umans";
import { buildUsageRequest, mockFetcher } from "./helpers";

const PROVIDER_ID = "umans";
const USAGE_URL = "https://api.code.umans.ai/v1/usage";
const API_KEY = "sk-umans-unit-test";
const NOW_MS = 1787011200500;

function usageRequest() {
  return buildUsageRequest({
    providerId: PROVIDER_ID,
    connectorId: PROVIDER_ID,
    credential: { kind: "apiKey", secret: API_KEY },
  });
}

function runFetch(fetcher: ReturnType<typeof mockFetcher>) {
  return umansConnector.fetchUsage({ request: usageRequest(), fetcher, nowMs: NOW_MS });
}

describe("Umans wire conformance", () => {
  test.each([[79.9, "ok"], [80, "warning"], [89.9, "warning"], [95, "critical"], [99.9, "critical"], [100, "exhausted"], [120, "exhausted"]] as const)("keeps exact independent ratios at %s percent", async (used, severity) => {
    const response = await runFetch(mockFetcher({ [`GET ${USAGE_URL}`]: { status: 200, body: { limits: { requests: { limit: 100, hard_cap: 200 }, concurrency: { limit: 100 } }, usage: { weighted_in_window: used, requests_in_window: 2 * used, concurrent_sessions: used } } } }));
    expect(response.report.windows.map(window => window.resolvedFraction)).toEqual([used / 100, used / 100, used / 100]);
    expect(response.report.windows.map(window => window.severity)).toEqual([severity, severity, severity]);
  });
  test.each([
    [
      -1,
      100,
      {
        id: "umans:concurrency",
        label: "Concurrency",
        unit: "requests",
        resolvedFraction: -0.01,
        severity: "ok",
        used: -1,
        limit: 100,
      },
    ],
    [
      0,
      0,
      {
        id: "umans:concurrency",
        label: "Concurrency",
        unit: "requests",
        severity: "unknown",
        used: 0,
        limit: 0,
      },
    ],
  ] as const)("passes impossible amounts %s/%s through for the app to skip", async (used, limit, window) => {
    const response = await runFetch(
      mockFetcher({ [`GET ${USAGE_URL}`]: { status: 200, body: { usage: { concurrent_sessions: used }, limits: { concurrency: { limit } } } } }),
    );
    expect(response.report.windows).toEqual([window]);
  });
});
