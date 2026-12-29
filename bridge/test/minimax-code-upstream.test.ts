/**
 * Post-switch conformance tests for MiniMax Token Plan, covering the
 * recorded plan answers, status codes, unavailable buckets, partial windows,
 * refusals and timeouts through the public connector entry.
 *
 * Expectations describe the wire result once the usage reader is the
 * unchanged upstream copy behind the shared adapter. Fields with no bridge
 * slot (scope, window durationMs, notes, metadata, raw) and the upstream
 * configured-baseUrl variants (no bridge input) are recorded in the lane note.
 */
import { describe, expect, test } from "bun:test";
import { minimaxCodeConnector } from "../src/providers/minimax-code";
import type { Fetcher } from "../src/connectors/provider-http";
import { BridgeError } from "../src/protocol";
import type { BridgeCredential, BridgeErrorKind } from "../src/protocol";
import { buildUsageRequest, expectNoModelFields, mockFetcher } from "./helpers";

const PROVIDER_ID = "minimax-code";
const CONNECTOR_VERSION = "minimax-code-1";
const REMAINS_URL = "https://api.minimax.io/v1/token_plan/remains";
const API_KEY = "sk-minimax-code-upstream-test";
const NOW_MS = 1_787_011_200_500;
const ACCOUNT_REF = "00000000-0000-4000-8000-0000000000aa";

const INTERVAL_START = 1_785_009_600_000;
const INTERVAL_END = 1_785_024_000_000;
const WEEKLY_START = 1_784_505_600_000;
const WEEKLY_END = 1_785_110_400_000;

type Bucket = Record<string, number | string | undefined>;

/** One `model_remains[]` entry; defaults are a live plan bucket from the upstream answer. */
function bucket(model_name: string, overrides: Bucket = {}): Bucket {
  return {
    model_name,
    start_time: INTERVAL_START,
    end_time: INTERVAL_END,
    current_interval_total_count: 0,
    current_interval_usage_count: 0,
    current_interval_remaining_percent: 90,
    current_interval_status: 1,
    weekly_start_time: WEEKLY_START,
    weekly_end_time: WEEKLY_END,
    current_weekly_total_count: 0,
    current_weekly_usage_count: 0,
    current_weekly_remaining_percent: 78,
    current_weekly_status: 1,
    ...overrides,
  };
}

/** A metered bucket: request counts on both windows over a 24h interval. */
const video = (overrides: Bucket = {}): Bucket =>
  bucket("video", {
    start_time: INTERVAL_END - 86_400_000,
    current_interval_total_count: 3,
    current_interval_usage_count: 1,
    current_interval_remaining_percent: 100,
    current_weekly_total_count: 21,
    current_weekly_usage_count: 1,
    current_weekly_remaining_percent: 100,
    ...overrides,
  });

/** The bucket shape MiniMax returns for a model the plan does not include. */
const notInPlan = (name: string, overrides: Bucket = {}): Bucket =>
  bucket(name, {
    current_interval_remaining_percent: 100,
    current_interval_status: 3,
    current_weekly_remaining_percent: 100,
    current_weekly_status: 3,
    ...overrides,
  });

const payloadOf = (...buckets: Bucket[]) => ({
  model_remains: buckets,
  base_resp: { status_code: 0, status_msg: "success" },
});

function usageRequest(overrides: Parameters<typeof buildUsageRequest>[0] = {}) {
  return buildUsageRequest({
    providerId: PROVIDER_ID,
    connectorId: PROVIDER_ID,
    credential: { kind: "apiKey", secret: API_KEY },
    accountRef: ACCOUNT_REF,
    ...overrides,
  });
}

function runFetch(fetcher: Fetcher, request = usageRequest()) {
  return minimaxCodeConnector.fetchUsage({ request, fetcher, nowMs: NOW_MS });
}

async function bridgeErrorFrom(action: () => Promise<unknown>): Promise<BridgeError> {
  try {
    await action();
  } catch (error) {
    if (error instanceof BridgeError) {
      return error;
    }
    throw new Error(`expected BridgeError, got ${String(error)}`);
  }
  throw new Error("expected BridgeError but the action succeeded");
}

describe("MiniMax upstream answer conformance", () => {
  test("maps general and video buckets to the upstream ids, labels, amounts and reset times", async () => {
    const fetcher = mockFetcher({
      [`GET ${REMAINS_URL}`]: { status: 200, body: payloadOf(bucket("general"), video()) },
    });
    const request = usageRequest();
    const response = await runFetch(fetcher, request);

    expect(fetcher.calls).toHaveLength(1);
    const call = fetcher.calls[0];
    if (call === undefined) {
      throw new Error("expected a MiniMax remains request");
    }
    expect(call.method).toBe("GET");
    expect(call.url).toBe(REMAINS_URL);
    const headers = new Headers(call.init.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${API_KEY}`);
    expect(headers.get("accept")).toBe("application/json");
    expect(call.init.body).toBeUndefined();
    expect(call.init.signal).toBeInstanceOf(AbortSignal);

    expect(response.schemaVersion).toBe("1.3.0");
    expect(response.requestId).toBe(request.requestId);
    expect(response.providerId).toBe(PROVIDER_ID);
    expect(response.connectorId).toBe(PROVIDER_ID);
    expect(response.accountRef).toBe(ACCOUNT_REF);
    expect(response.status).toBe("ok");
    expect(response.completedAtMs).toBe(NOW_MS);
    expect(response.report).toMatchObject({
      productKind: "quota",
      sourceKind: "firstPartyApi",
      fetchedAtMs: NOW_MS,
      connectorVersion: CONNECTOR_VERSION,
    });

    expect(response.report.windows.map((window) => window.id)).toEqual([
      "general:4h",
      "general:7d",
      "video:24h",
      "video:7d",
    ]);
    const [interval, weekly, videoInterval, videoWeekly] = response.report.windows;
    expect(interval).toMatchObject({
      id: "general:4h",
      windowSeconds: 14_400,
      unit: "percent",
      severity: "ok",
      used: 10,
      resolvedFraction: 0.1,
      remaining: 90,
      resetsAtMs: INTERVAL_END,
    });
    expect(weekly).toMatchObject({
      id: "general:7d",
      windowSeconds: 604_800,
      unit: "percent",
      severity: "ok",
      used: 22,
      resolvedFraction: 0.22,
      remaining: 78,
      resetsAtMs: WEEKLY_END,
    });
    expect(videoInterval).toMatchObject({
      id: "video:24h",
      label: "Video",
      windowSeconds: 86_400,
      unit: "percent",
      severity: "ok",
      used: 0,
      resolvedFraction: 0,
      remaining: 100,
      resetsAtMs: INTERVAL_END,
    });
    expect(videoWeekly).toMatchObject({
      id: "video:7d",
      label: "Video",
      windowSeconds: 604_800,
      unit: "percent",
      severity: "ok",
      used: 0,
      resolvedFraction: 0,
      remaining: 100,
      resetsAtMs: WEEKLY_END,
    });
    expectNoModelFields(response.report);
  });

  test.each<[string, BridgeErrorKind, unknown]>([
    [
      "a 200 envelope rejection",
      "authRequired",
      { base_resp: { status_code: 1004, status_msg: "login fail: Please carry the API secret key" } },
    ],
    ["an invalid key", "authRequired", { base_resp: { status_code: 2049, status_msg: "invalid api key" } }],
    ["a key of another plan", "authRequired", { base_resp: { status_code: 2057, status_msg: "not token plan token" } }],
    ["a rate limit", "rateLimited", { base_resp: { status_code: 1002, status_msg: "rate limit" } }],
    ["a plan that is limited or not active", "upstreamError", { base_resp: { status_code: 2062, status_msg: "M Plan rate limit reached" } }],
    ["trouble of the service", "upstreamError", { base_resp: { status_code: 1000, status_msg: "unknown error" } }],
    ["a code we do not know", "upstreamError", { base_resp: { status_code: 9999, status_msg: "new" } }],
    ["an empty model_remains list", "noData", { model_remains: [], base_resp: { status_code: 0 } }],
    ["every model outside the plan", "noData", payloadOf(notInPlan("general"), notInPlan("video"))],
    ["a missing base_resp envelope", "malformedPayload", { model_remains: [bucket("general")] }],
  ])("maps %s to %s", async (_label, kind, body) => {
    const fetcher = mockFetcher({ [`GET ${REMAINS_URL}`]: { status: 200, body } });
    const error = await bridgeErrorFrom(() => runFetch(fetcher));
    expect(error.kind).toBe(kind);
    expect(error.message).not.toContain(API_KEY);
    expect(fetcher.calls).toHaveLength(1);
  });

  test.each<[string, "authRequired" | "missingCredential", BridgeCredential]>([
    ["an oauth", "authRequired", { kind: "oauth", secret: API_KEY, oauth: { access: API_KEY } }],
    ["a none", "missingCredential", { kind: "none" }],
  ])("rejects %s credential as %s without sending any request", async (_label, kind, credential) => {
    const fetcher = mockFetcher([]);
    const error = await bridgeErrorFrom(() => runFetch(fetcher, usageRequest({ credential })));
    expect(error.kind).toBe(kind);
    expect(error.message).not.toContain(API_KEY);
    expect(fetcher.calls).toHaveLength(0);
  });

  test("marks a spent window exhausted and drops a bucket with no percentages", async () => {
    const fetcher = mockFetcher({
      [`GET ${REMAINS_URL}`]: {
        status: 200,
        body: payloadOf(
          bucket("general", { current_interval_remaining_percent: 0 }),
          video({ current_interval_remaining_percent: undefined, current_weekly_remaining_percent: undefined }),
        ),
      },
    });
    const response = await runFetch(fetcher);
    expect(response.report.windows.map((window) => window.id)).toEqual(["general:4h", "general:7d"]);
    expect(response.report.windows[0]).toMatchObject({
      id: "general:4h",
      severity: "exhausted",
      used: 100,
      resolvedFraction: 1,
    });
    expect(response.report.windows[1]).toMatchObject({ id: "general:7d", used: 22, severity: "ok" });
  });

  test.each<[string, number | undefined]>([
    ["without a percentage", undefined],
    ["with a stale percentage", 90],
  ])("reports a window the endpoint marks exhausted %s as fully used", async (_label, percent) => {
    const fetcher = mockFetcher({
      [`GET ${REMAINS_URL}`]: {
        status: 200,
        body: payloadOf(
          bucket("general", {
            current_interval_status: 2,
            ...(percent === undefined ? { current_interval_remaining_percent: undefined } : { current_interval_remaining_percent: percent }),
          }),
        ),
      },
    });
    const response = await runFetch(fetcher);
    expect(response.report.windows.find((window) => window.id === "general:4h")).toMatchObject({
      severity: "exhausted",
      used: 100,
      resolvedFraction: 1,
      ...(percent === undefined ? {} : { remaining: 0 }),
    });
    expect(response.report.windows.find((window) => window.id === "general:7d")).toMatchObject({
      severity: "ok",
    });
  });

  test("keeps a model outside the plan out of the reported quota", async () => {
    const fetcher = mockFetcher({
      [`GET ${REMAINS_URL}`]: { status: 200, body: payloadOf(bucket("general"), notInPlan("video")) },
    });
    const response = await runFetch(fetcher);
    expect(response.report.windows.map((window) => window.id)).toEqual(["general:4h", "general:7d"]);
    expectNoModelFields(response.report);
  });

  test.each(["weekly", "interval"])(
    "keeps a bucket whose %s window is metered though the other is not in the plan",
    async (window) => {
      const fetcher = mockFetcher({
        [`GET ${REMAINS_URL}`]: {
          status: 200,
          body: payloadOf(
            notInPlan("video", {
              [`current_${window}_status`]: 1,
              [`current_${window}_total_count`]: window === "weekly" ? 21 : 3,
              [`current_${window}_usage_count`]: 1,
              [`current_${window}_remaining_percent`]: 40,
            }),
          ),
        },
      });
      const response = await runFetch(fetcher);
      expect(response.report.windows.map((entry) => entry.id)).toEqual(["video:4h", "video:7d"]);
      const meteredId = window === "weekly" ? "video:7d" : "video:4h";
      const otherId = window === "weekly" ? "video:4h" : "video:7d";
      expect(response.report.windows.find((entry) => entry.id === meteredId)).toMatchObject({
        used: 60,
        resolvedFraction: 0.6,
        severity: "ok",
      });
      expect(response.report.windows.find((entry) => entry.id === otherId)).toMatchObject({
        used: 0,
        resolvedFraction: 0,
        severity: "ok",
      });
      expectNoModelFields(response.report);
    },
  );

  test("uses the reported percentage for a status 3 window instead of forcing zero", async () => {
    const fetcher = mockFetcher({
      [`GET ${REMAINS_URL}`]: {
        status: 200,
        body: payloadOf(bucket("general", { current_interval_status: 3, current_interval_remaining_percent: 40 })),
      },
    });
    const response = await runFetch(fetcher);
    expect(response.report.windows.find((window) => window.id === "general:4h")).toMatchObject({
      used: 60,
      resolvedFraction: 0.6,
      severity: "ok",
    });
  });

  test("shows the status-3 interval window without a percentage as 0% used and without a limit", async () => {
    const fetcher = mockFetcher({
      [`GET ${REMAINS_URL}`]: {
        status: 200,
        body: payloadOf(
          bucket("general", {
            current_interval_status: 3,
            current_interval_remaining_percent: undefined,
          }),
        ),
      },
    });
    const response = await runFetch(fetcher);
    const [interval, weekly] = response.report.windows;
    expect(interval).toMatchObject({
      id: "general:4h",
      used: 0,
      resolvedFraction: 0,
      severity: "ok",
    });
    expect(interval).not.toHaveProperty("limit");
    expect(weekly).toMatchObject({ id: "general:7d", used: 22 });
  });

  test("tells the person what the service means by 2062", async () => {
    const fetcher = mockFetcher({ [`GET ${REMAINS_URL}`]: { status: 200, body: { base_resp: { status_code: 2062, status_msg: "private text" } } } });
    const error = await bridgeErrorFrom(() => runFetch(fetcher));
    expect(error.message).toContain("구독 상태를 확인해 주세요");
    expect(error.message).not.toContain("private text");
  });

  test("maps 403 to permissionDenied without leaking the key", async () => {
    const fetcher = mockFetcher({
      [`GET ${REMAINS_URL}`]: { status: 403, body: { message: "forbidden" } },
    });
    const error = await bridgeErrorFrom(() => runFetch(fetcher));
    expect(error.kind).toBe("permissionDenied");
    expect(error.message).not.toContain(API_KEY);
  });

  test("maps a timed-out request to timeout without leaking the key", async () => {
    let called = false;
    const fetcher: Fetcher = async () => {
      called = true;
      throw new DOMException("deadline exceeded", "TimeoutError");
    };
    const error = await bridgeErrorFrom(() => runFetch(fetcher));
    expect(called).toBe(true);
    expect(error.kind).toBe("timeout");
    expect(error.message).not.toContain(API_KEY);
  });
});
