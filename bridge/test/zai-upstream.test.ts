import { describe, expect, test } from "bun:test";
import { zaiConnector } from "../src/providers/zai";
import { BridgeError } from "../src/protocol";
import type { BridgeCredential } from "../src/protocol";
import { buildUsageRequest, expectNoModelFields, mockFetcher } from "./helpers";

const NOW_MS = 1787011200500;
const QUOTA_URL = "https://api.z.ai/api/monitor/usage/quota/limit";
const MODEL_USAGE_URL = "https://api.z.ai/api/monitor/usage/model-usage";
const API_KEY = "zai-test-key";
const OAUTH_ACCESS = "minted-id.minted-secret";

/** Upstream makeCtx: quota payload plus the model-usage metadata answer. */
function quotaFetcher(payload: unknown) {
  return mockFetcher([
    {
      when: (method, url) => method === "GET" && url === QUOTA_URL,
      respond: { status: 200, body: payload },
    },
    {
      when: (method, url) => method === "GET" && url.startsWith(`${MODEL_USAGE_URL}?`),
      respond: { status: 200, body: { success: true, data: {} } },
    },
  ]);
}

function usageRequest(credential: BridgeCredential = { kind: "apiKey", secret: API_KEY }) {
  return buildUsageRequest({ providerId: "zai", connectorId: "zai", credential });
}

function readLimits(
  limits: readonly unknown[],
  extra: Readonly<Record<string, unknown>> = {},
  credential: BridgeCredential = { kind: "apiKey", secret: API_KEY },
) {
  return zaiConnector.fetchUsage({
    request: usageRequest(credential),
    fetcher: quotaFetcher({ success: true, data: { limits, ...extra } }),
    nowMs: NOW_MS,
  });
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

describe("zai upstream answers after the switch", () => {
  test("preserves Z.AI token quota windows instead of treating them as separate accounts", async () => {
    const warnings: string[] = [];
    const response = await readLimits([
      {
        type: "TIME_LIMIT",
        usage: 100,
        currentValue: 0,
        percentage: 0,
        unit: 5,
        number: 1,
        usageDetails: ["search-prime", "web-reader", "zread"].map((modelCode) => ({ modelCode, usage: 0 })),
      },
      { type: "TOKENS_LIMIT", percentage: 82, nextResetTime: 1782656863894, unit: 3, number: 5 },
      { type: "TOKENS_LIMIT", percentage: 38, nextResetTime: 1783165208993, unit: 6, number: 7 },
    ]);
    expect(response.report.windows).toEqual([
      {
        id: "zai:features:zread:1mo",
        label: "ZAI Zread Quota",
        unit: "requests",
        resolvedFraction: 0,
        severity: "ok",
        used: 0,
        limit: 100,
      },
      {
        id: "zai:tokens:5h",
        label: "ZAI 5 Hours Token Quota",
        unit: "tokens",
        resolvedFraction: 0.82,
        severity: "warning",
        resetsAtMs: 1782656863894,
      },
      {
        id: "zai:tokens:1w",
        label: "ZAI Weekly Token Quota",
        unit: "tokens",
        resolvedFraction: 0.38,
        severity: "ok",
        resetsAtMs: 1783165208993,
      },
    ]);
    expect(warnings).toEqual([]);
    expectNoModelFields(response);
  });

  test("keeps distinct Z.AI quota windows without known durations", async () => {
    const response = await readLimits([
      { type: "TOKENS_LIMIT", percentage: 30, unit: 7, number: 1 },
      { type: "TOKENS_LIMIT", percentage: 40, unit: 8, number: 1 },
    ]);
    expect(response.report.windows).toEqual([
      {
        id: "zai:tokens:1u7",
        label: "ZAI Quota Token Quota",
        unit: "tokens",
        resolvedFraction: 0.3,
        severity: "ok",
      },
      {
        id: "zai:tokens:1u8",
        label: "ZAI Quota Token Quota",
        unit: "tokens",
        resolvedFraction: 0.4,
        severity: "ok",
      },
    ]);
  });

  test("supports both api-key and oauth credentials, rejecting oauth rows with no access token", async () => {
    const apiKeyResponse = await readLimits([
      { type: "TOKENS_LIMIT", percentage: 82, nextResetTime: 1782656863894, unit: 3, number: 5 },
    ]);
    expect(apiKeyResponse.report.windows.map((window) => window.id)).toEqual(["zai:tokens:5h"]);

    const oauthResponse = await readLimits(
      [{ type: "TOKENS_LIMIT", percentage: 82, nextResetTime: 1782656863894, unit: 3, number: 5 }],
      {},
      { kind: "oauth", secret: OAUTH_ACCESS, oauth: { access: OAUTH_ACCESS } },
    );
    expect(oauthResponse.report.windows.map((window) => window.id)).toEqual(["zai:tokens:5h"]);

    const fetcher = mockFetcher([]);
    const error = await bridgeErrorFrom(() =>
      zaiConnector.fetchUsage({
        request: usageRequest({ kind: "oauth", secret: "", oauth: { access: "" } }),
        fetcher,
        nowMs: NOW_MS,
      }),
    );
    expect(error.kind).toBe("authRequired");
    expect(fetcher.calls).toHaveLength(0);
  });

  test("fetches quota for an oauth sign-in credential using the minted key as the auth header", async () => {
    const fetcher = quotaFetcher({
      success: true,
      data: { limits: [{ type: "TOKENS_LIMIT", percentage: 82, nextResetTime: 1782656863894, unit: 3, number: 5 }] },
    });
    const response = await zaiConnector.fetchUsage({
      request: usageRequest({ kind: "oauth", secret: OAUTH_ACCESS, oauth: { access: OAUTH_ACCESS } }),
      fetcher,
      nowMs: NOW_MS,
    });
    expect(response.report.windows.map((window) => window.id)).toEqual(["zai:tokens:5h"]);
    const quotaCall = fetcher.calls.find((call) => call.url === QUOTA_URL);
    if (quotaCall === undefined) {
      throw new Error("expected the quota endpoint to be called");
    }
    expect(new Headers(quotaCall.init.headers).get("Authorization")).toBe(OAUTH_ACCESS);
  });

  test("parses GLM Coding Plan credit windows (5h + weekly) and drops the plan tier from the wire", async () => {
    const response = await readLimits(
      [
        {
          type: "CREDIT_LIMIT",
          unit: 3,
          number: 5,
          usage: 12000,
          currentValue: 1438,
          remaining: 10561,
          percentage: 11,
        },
        {
          type: "CREDIT_LIMIT",
          unit: 6,
          number: 1,
          usage: 60000,
          currentValue: 2254,
          remaining: 57745,
          percentage: 3,
        },
      ],
      { level: "pro" },
    );
    expect(response.report.windows).toEqual([
      {
        id: "zai:credits:5h",
        label: "ZAI 5 Hours Credit Quota",
        unit: "credits",
        resolvedFraction: 1438 / 12000,
        severity: "ok",
        used: 1438,
        limit: 12000,
      },
      {
        id: "zai:credits:1w",
        label: "ZAI Weekly Credit Quota",
        unit: "credits",
        resolvedFraction: 2254 / 60000,
        severity: "ok",
        used: 2254,
        limit: 60000,
      },
    ]);
    expect(Object.keys(response.report)).not.toContain("planType");
  });

  test("falls back to the rounded percentage when the credit meter omits absolutes", async () => {
    const response = await readLimits([
      { type: "CREDIT_LIMIT", percentage: 97, nextResetTime: 1787804173065, unit: 3, number: 5 },
    ]);
    expect(response.report.windows).toEqual([
      {
        id: "zai:credits:5h",
        label: "ZAI 5 Hours Credit Quota",
        unit: "percent",
        resolvedFraction: 0.97,
        severity: "critical",
        resetsAtMs: 1787804173065,
      },
    ]);
  });

  test("keeps credit units when only remaining is available", async () => {
    const response = await readLimits([{ type: "CREDIT_LIMIT", remaining: 1234, unit: 3, number: 5 }]);
    expect(response.report.windows).toEqual([
      {
        id: "zai:credits:5h",
        label: "ZAI 5 Hours Credit Quota",
        unit: "credits",
        severity: "unknown",
        remaining: 1234,
      },
    ]);
  });

  test("keeps the server percentage for partial absolute meters", async () => {
    const response = await readLimits([
      { type: "CREDIT_LIMIT", currentValue: 1200, percentage: 12, unit: 3, number: 5 },
      { type: "CREDIT_LIMIT", usage: 10000, percentage: 12, unit: 6, number: 1 },
      { type: "CREDIT_LIMIT", remaining: 1234, percentage: 42, unit: 3, number: 5 },
    ]);
    expect(response.report.windows).toEqual([
      {
        id: "zai:credits:5h",
        label: "ZAI 5 Hours Credit Quota",
        unit: "credits",
        resolvedFraction: 0.12,
        severity: "ok",
        used: 1200,
      },
      {
        id: "zai:credits:1w",
        label: "ZAI Weekly Credit Quota",
        unit: "credits",
        resolvedFraction: 0.12,
        severity: "ok",
        limit: 10000,
      },
      {
        id: "zai:credits:5h",
        label: "ZAI 5 Hours Credit Quota",
        unit: "credits",
        resolvedFraction: 0.42,
        severity: "ok",
        remaining: 1234,
      },
    ]);
  });

  test("reports a remaining-only row at 100% as exhausted and ranks it above a lighter row in its window", async () => {
    const response = await readLimits([
      { type: "TOKENS_LIMIT", percentage: 10, unit: 3, number: 5 },
      { type: "CREDIT_LIMIT", remaining: 0, percentage: 100, unit: 3, number: 5 },
      { type: "CREDIT_LIMIT", currentValue: 5, usage: 0, percentage: 100, unit: 6, number: 1 },
    ]);
    expect(response.report.windows).toEqual([
      {
        id: "zai:tokens:5h",
        label: "ZAI 5 Hours Token Quota",
        unit: "tokens",
        resolvedFraction: 0.1,
        severity: "ok",
      },
      {
        id: "zai:credits:5h",
        label: "ZAI 5 Hours Credit Quota",
        unit: "credits",
        resolvedFraction: 1,
        severity: "exhausted",
        remaining: 0,
      },
      {
        id: "zai:credits:1w",
        label: "ZAI Weekly Credit Quota",
        unit: "credits",
        resolvedFraction: 1,
        severity: "exhausted",
        used: 5,
      },
    ]);
  });

  test("keeps one ranked limit per window when tokens and credits meters coexist", async () => {
    const response = await readLimits([
      { type: "TOKENS_LIMIT", percentage: 82, nextResetTime: 1787804173065, unit: 3, number: 5 },
      { type: "CREDIT_LIMIT", usage: 12000, currentValue: 1438, percentage: 11, unit: 3, number: 5 },
      { type: "TOKENS_LIMIT", percentage: 38, nextResetTime: 1788223121997, unit: 6 },
      { type: "CREDIT_LIMIT", usage: 60000, currentValue: 2254, percentage: 3, unit: 6 },
    ]);
    expect(response.report.windows).toEqual([
      {
        id: "zai:tokens:5h",
        label: "ZAI 5 Hours Token Quota",
        unit: "tokens",
        resolvedFraction: 0.82,
        severity: "warning",
        resetsAtMs: 1787804173065,
      },
      {
        id: "zai:credits:5h",
        label: "ZAI 5 Hours Credit Quota",
        unit: "credits",
        resolvedFraction: 1438 / 12000,
        severity: "ok",
        used: 1438,
        limit: 12000,
      },
      {
        id: "zai:tokens:1w",
        label: "ZAI Weekly Token Quota",
        unit: "tokens",
        resolvedFraction: 0.38,
        severity: "ok",
        resetsAtMs: 1788223121997,
      },
      {
        id: "zai:credits:1w",
        label: "ZAI Weekly Credit Quota",
        unit: "credits",
        resolvedFraction: 2254 / 60000,
        severity: "ok",
        used: 2254,
        limit: 60000,
      },
    ]);
  });

  test("treats an account without a GLM Coding Plan as nothing to meter, not an invalid response", async () => {
    const fetchWithMsg = (msg: string) =>
      zaiConnector.fetchUsage({
        request: usageRequest(),
        fetcher: quotaFetcher({ code: 500, msg, success: false }),
        nowMs: NOW_MS,
      });

    expect((await bridgeErrorFrom(() => fetchWithMsg("当前用户不存在coding plan"))).kind).toBe("noData");
    expect((await bridgeErrorFrom(() => fetchWithMsg("您的coding plan已过期"))).kind).toBe("malformedPayload");
    expect((await bridgeErrorFrom(() => fetchWithMsg("internal error"))).kind).toBe("malformedPayload");
  });
});

describe("zai upstream connector errors and multi-call answers", () => {
  test("calls the quota endpoint then the extra model-usage endpoint on the same host", async () => {
    const fetcher = quotaFetcher({
      success: true,
      data: { limits: [{ type: "TOKENS_LIMIT", percentage: 82, nextResetTime: 1782656863894, unit: 3, number: 5 }] },
    });
    const response = await zaiConnector.fetchUsage({
      request: usageRequest(),
      fetcher,
      nowMs: NOW_MS,
    });
    expect(response.status).toBe("ok");
    expect(fetcher.calls.map((call) => call.method)).toEqual(["GET", "GET"]);
    expect(fetcher.calls[0]?.url).toBe(QUOTA_URL);
    expect(fetcher.calls[1]?.url.startsWith(`${MODEL_USAGE_URL}?`)).toBe(true);
    const quotaHeaders = new Headers(fetcher.calls[0]?.init.headers);
    expect(quotaHeaders.get("Authorization")).toBe(API_KEY);
    expect(quotaHeaders.get("Content-Type")).toBe("application/json");
    expect(quotaHeaders.get("User-Agent")).toBe("omp/19.8.15");
    expect(fetcher.calls[0]?.init.body).toBeUndefined();
  });

  test("maps a refused login on the quota call to authRequired without the key", async () => {
    const fetcher = quotaFetcher({});
    const refused = mockFetcher([
      {
        when: (method, url) => method === "GET" && url === QUOTA_URL,
        respond: { status: 401, body: { code: 401, msg: `unauthorized ${API_KEY}` } },
      },
    ]);
    const error = await bridgeErrorFrom(() =>
      zaiConnector.fetchUsage({ request: usageRequest(), fetcher: refused, nowMs: NOW_MS }),
    );
    expect(error.kind).toBe("authRequired");
    expect(error.message).not.toContain(API_KEY);
    expect(fetcher.calls).toHaveLength(0);
  });

  test("maps 429 with Retry-After to rateLimited with retryAfterMs", async () => {
    const fetcher = mockFetcher([
      {
        when: (method, url) => method === "GET" && url === QUOTA_URL,
        respond: { status: 429, headers: { "retry-after": "30" }, body: { code: 429, msg: "slow down" } },
      },
    ]);
    const error = await bridgeErrorFrom(() =>
      zaiConnector.fetchUsage({ request: usageRequest(), fetcher, nowMs: NOW_MS }),
    );
    expect(error.kind).toBe("rateLimited");
    expect(error.retryAfterMs).toBe(30_000);
  });

  test("keeps the report when only the extra model-usage call fails", async () => {
    const fetcher = mockFetcher([
      {
        when: (method, url) => method === "GET" && url === QUOTA_URL,
        respond: {
          status: 200,
          body: {
            success: true,
            data: { limits: [{ type: "TOKENS_LIMIT", percentage: 82, nextResetTime: 1782656863894, unit: 3, number: 5 }] },
          },
        },
      },
      {
        when: (method, url) => method === "GET" && url.startsWith(`${MODEL_USAGE_URL}?`),
        respond: { status: 500, body: { success: false, msg: "internal error" } },
      },
    ]);
    const response = await zaiConnector.fetchUsage({ request: usageRequest(), fetcher, nowMs: NOW_MS });
    expect(response.report.windows).toEqual([
      {
        id: "zai:tokens:5h",
        label: "ZAI 5 Hours Token Quota",
        unit: "tokens",
        resolvedFraction: 0.82,
        severity: "warning",
        resetsAtMs: 1782656863894,
      },
    ]);
    expect(fetcher.calls).toHaveLength(2);
  });

  test("reports a failed quota call with a successful model-usage answer as the quota status", async () => {
    const fetcher = mockFetcher([
      {
        when: (method, url) => method === "GET" && url === QUOTA_URL,
        respond: { status: 429, headers: { "retry-after": "30" }, body: { code: 429, msg: "slow down" } },
      },
      {
        when: (method, url) => method === "GET" && url.startsWith(`${MODEL_USAGE_URL}?`),
        respond: { status: 200, body: { success: true, data: {} } },
      },
    ]);
    const error = await bridgeErrorFrom(() =>
      zaiConnector.fetchUsage({ request: usageRequest(), fetcher, nowMs: NOW_MS }),
    );
    expect(error.kind).toBe("rateLimited");
    expect(error.retryAfterMs).toBe(30_000);
  });

  test("names a non-plan success:false answer as unreadable without server text", async () => {
    const fetcher = quotaFetcher({ success: false, code: 40001, msg: "bad key" });
    const error = await bridgeErrorFrom(() =>
      zaiConnector.fetchUsage({ request: usageRequest(), fetcher, nowMs: NOW_MS }),
    );
    expect(error.kind).toBe("malformedPayload");
    expect(error.message).not.toContain("bad key");
  });

  test("maps an empty limits array to malformedPayload", async () => {
    const fetcher = quotaFetcher({ success: true, code: 200, data: { limits: [] } });
    const error = await bridgeErrorFrom(() =>
      zaiConnector.fetchUsage({ request: usageRequest(), fetcher, nowMs: NOW_MS }),
    );
    expect(error.kind).toBe("malformedPayload");
  });

  test("ends at the request deadline", async () => {
    const fetcher = (_url: string, init: RequestInit): Promise<Response> =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    const error = await bridgeErrorFrom(() =>
      zaiConnector.fetchUsage({
        request: buildUsageRequest({
          providerId: "zai",
          connectorId: "zai",
          credential: { kind: "apiKey", secret: API_KEY },
          deadlineAtMs: NOW_MS + 20,
        }),
        fetcher,
        nowMs: NOW_MS,
      }),
    );
    expect(error.kind).toBe("timeout");
    expect(error.message).not.toContain(API_KEY);
  });

  test("maps a network failure to transport without the error text", async () => {
    const fetcher = async (): Promise<Response> => {
      throw new TypeError(`connection refused for ${API_KEY} at https://private.example/quota`);
    };
    const error = await bridgeErrorFrom(() =>
      zaiConnector.fetchUsage({ request: usageRequest(), fetcher, nowMs: NOW_MS }),
    );
    expect(error.kind).toBe("transport");
    expect(error.message).toBe("network failure contacting ZAI quota endpoint");
  });
});
