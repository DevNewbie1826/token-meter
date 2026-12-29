import { describe, expect, test } from "bun:test";
import { syntheticConnector } from "../src/providers/synthetic";
import { BridgeError } from "../src/protocol";
import type { BridgeRequest, UsageWindow } from "../src/protocol";
import { buildUsageRequest, mockFetcher } from "./helpers";

// Post-switch contract for the unchanged upstream Synthetic quota reader
// (packages/ai/src/usage/synthetic.ts at the pinned release) mapped to the
// TokenMeter/1.3.0 wire by the shared adapter. Cases are adapted from
// bridge/upstream/answers/synthetic-usage.test.ts.txt; no upstream module is
// imported here.

const KEY = "sk-synthetic-upstream-unit";
const QUOTAS_URL = "https://api.synthetic.new/v2/quotas";
const NOW_MS = 1787011200500;

const PLAN_FIXTURE = {
  planWeeklyLimit: {
    nextRegenAt: "2026-07-10T08:17:04.000Z",
    percentRemaining: 7.615,
    nextRegenPercent: 2,
  },
};

type WireWindow = UsageWindow;

function usageRequest(overrides: Partial<BridgeRequest> = {}): BridgeRequest {
  return buildUsageRequest({
    providerId: "synthetic",
    connectorId: "synthetic",
    credential: { kind: "apiKey", secret: KEY },
    ...overrides,
  });
}

function quotasFetcher(body: unknown, status = 200, headers?: Record<string, string>) {
  return mockFetcher({
    [`GET ${QUOTAS_URL}`]: { status, body, ...(headers === undefined ? {} : { headers }) },
  });
}

async function fetchUsage(
  fetcher: (url: string, init: RequestInit) => Promise<Response>,
  request: BridgeRequest = usageRequest(),
) {
  return syntheticConnector.fetchUsage({ request, fetcher, nowMs: NOW_MS });
}

async function expectBridgeError(action: () => Promise<unknown>): Promise<BridgeError> {
  try {
    await action();
  } catch (error) {
    if (error instanceof BridgeError) {
      return error;
    }
    throw error;
  }
  throw new Error("expected BridgeError");
}

function onlyWindow(windows: readonly UsageWindow[]): WireWindow {
  expect(windows).toHaveLength(1);
  const window = windows[0];
  if (window === undefined) {
    throw new Error("expected one wire window");
  }
  return window;
}

describe("synthetic upstream answer parity", () => {
  test("an answer with only planWeeklyLimit gives one percentage, without invented amounts", async () => {
    const fetcher = quotasFetcher(PLAN_FIXTURE);
    const request = usageRequest();
    const response = await fetchUsage(fetcher, request);

    expect(fetcher.calls).toHaveLength(1);
    const call = fetcher.calls[0];
    if (call === undefined) {
      throw new Error("expected a quotas request");
    }
    expect(call.method).toBe("GET");
    expect(call.url).toBe(QUOTAS_URL);
    const headers = new Headers(call.init.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(headers.get("content-type")).toBe("application/json");
    expect(call.init.body).toBeUndefined();
    expect(call.init.signal).toBeInstanceOf(AbortSignal);

    expect(response.schemaVersion).toBe("1.3.0");
    expect(response.status).toBe("ok");
    expect(response.requestId).toBe(request.requestId);
    expect(response.providerId).toBe("synthetic");
    expect(response.connectorId).toBe("synthetic");
    expect(response.accountRef).toBe(request.accountRef);
    expect(response.completedAtMs).toBe(NOW_MS);
    expect(response.report.productKind).toBe("quota");
    expect(response.report.sourceKind).toBe("firstPartyApi");
    expect(response.report.fetchedAtMs).toBe(NOW_MS);
    expect(response.report.connectorVersion).toBe("synthetic-1");

    const weekly = onlyWindow(response.report.windows);
    expect(weekly.id).toBe("synthetic:usd:7d");
    expect(weekly.label).toBe("Synthetic Credits");
    expect(weekly.unit).toBe("percent");
    expect(weekly.resolvedFraction).toBeCloseTo(1 - 7.615 / 100, 9);
    expect(weekly.severity).toBe("warning");
    // nextRegenAt is an incremental regen tick (upstream resetLabel "regen"),
    // not a full window reset; the closed 1.3.0 row has no resetLabel slot.
    expect(weekly.resetsAtMs).toBeUndefined();
    // This answer names no requests and no dollars.
    expect(weekly.used).toBeUndefined();
    expect(weekly.limit).toBeUndefined();
    expect(weekly.remaining).toBeUndefined();

    const serialized = JSON.stringify(response);
    expect(serialized).not.toContain(KEY);
    expect(serialized).not.toContain("planWeeklyLimit");
  });

  test("omits regen metadata when the plan does not report it", async () => {
    const response = await fetchUsage(quotasFetcher({ planWeeklyLimit: { percentRemaining: 50 } }));

    const weekly = onlyWindow(response.report.windows);
    expect(weekly.id).toBe("synthetic:usd:7d");
    expect(weekly.label).toBe("Synthetic Credits");
    expect(weekly.unit).toBe("percent");
    expect(weekly.resolvedFraction).toBe(0.5);
    expect(weekly.severity).toBe("ok");
    expect(weekly.resetsAtMs).toBeUndefined();
  });

  test("fully drained weekly credits (percentRemaining 0) are exhausted", async () => {
    const payload = { planWeeklyLimit: { ...PLAN_FIXTURE.planWeeklyLimit, percentRemaining: 0 } };
    const response = await fetchUsage(quotasFetcher(payload));

    const weekly = onlyWindow(response.report.windows);
    expect(weekly.resolvedFraction).toBe(1);
    expect(weekly.severity).toBe("exhausted");
  });

  test.each([{}, { subscription: { limit: 135, requests: 0, renewsAt: "2025-09-21T14:36:14.288Z" } }])("an answer without a field the reader knows %j is malformedPayload", async (payload) => {
    expect((await expectBridgeError(() => fetchUsage(quotasFetcher(payload)))).kind).toBe("malformedPayload");
  });

  test.each([
    ["planWeeklyLimit without percentRemaining", { planWeeklyLimit: { nextRegenAt: "2026-07-10T08:17:04.000Z" } }],
    ["non-object planWeeklyLimit", { planWeeklyLimit: "nope" }],
  ] as const)("a weekly limit without a share has nothing to show: %s", async (_name, payload) => {
    const error = await expectBridgeError(() => fetchUsage(quotasFetcher(payload)));
    expect(error.kind).toBe("noData");
    expect(error.message).not.toContain(KEY);
  });

  test("the plan's share keeps the dollars that come beside it, and dollars without a maximum their share", async () => {
    const credits = { percentRemaining: 25, maxCredits: "$24.00", remainingCredits: "$6.00" };
    const both = onlyWindow((await fetchUsage(quotasFetcher({ planWeeklyLimit: { percentRemaining: 25 }, weeklyTokenLimit: credits }))).report.windows);
    expect(both).toMatchObject({ unit: "usd", used: 18, limit: 24, resolvedFraction: 0.75 });
    const left = onlyWindow((await fetchUsage(quotasFetcher({ weeklyTokenLimit: { ...credits, maxCredits: null } }))).report.windows);
    expect(left).toMatchObject({ unit: "usd", remaining: 6, resolvedFraction: 0.75 });
  });

  test("keeps the plan's share when the older field has only a maximum", async () => {
    const row = onlyWindow((await fetchUsage(quotasFetcher({
      planWeeklyLimit: { percentRemaining: 25 },
      weeklyTokenLimit: { maxCredits: "$24" },
    }))).report.windows);
    expect(row).toMatchObject({ unit: "usd", limit: 24, resolvedFraction: 0.75 });
  });

  test("rejects unrelated providers or credentials before probing", async () => {
    const wrongProviderFetcher = quotasFetcher(PLAN_FIXTURE);
    const wrongProvider = await expectBridgeError(() =>
      fetchUsage(wrongProviderFetcher, usageRequest({ providerId: "openai" })),
    );
    expect(wrongProvider.kind).toBe("invalidProvider");
    expect(wrongProviderFetcher.calls).toHaveLength(0);

    const oauthFetcher = quotasFetcher(PLAN_FIXTURE);
    const oauthCredential = usageRequest({
      credential: {
        kind: "oauth",
        secret: KEY,
        oauth: { access: KEY },
      },
    });
    const wrongCredential = await expectBridgeError(() => fetchUsage(oauthFetcher, oauthCredential));
    expect(wrongCredential.kind).toBe("authRequired");
    expect(wrongCredential.message).not.toContain(KEY);
    expect(oauthFetcher.calls).toHaveLength(0);
  });

  test("returns no quota data for HTTP failure, network failure and malformed JSON", async () => {
    const unauthorized = await expectBridgeError(() =>
      fetchUsage(quotasFetcher({ message: "Unauthorized" }, 401)),
    );
    expect(unauthorized.kind).toBe("authRequired");
    expect(unauthorized.message).not.toContain(KEY);

    const offline = await expectBridgeError(() =>
      fetchUsage(async () => {
        throw new Error(`offline ${KEY}`);
      }),
    );
    expect(offline.kind).toBe("transport");
    expect(offline.message).not.toContain(KEY);
    expect(offline.message).not.toContain("offline");

    const malformed = await expectBridgeError(() =>
      fetchUsage(async () => new Response("not-json{{{{", { status: 200 })),
    );
    expect(malformed.kind).toBe("malformedPayload");
    expect(malformed.message).not.toContain(KEY);
  });

});
