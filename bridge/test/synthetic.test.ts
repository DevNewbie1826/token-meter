import { describe, expect, test } from "bun:test";
import { loginSynthetic, syntheticAuth, syntheticConnector } from "../src/providers/synthetic";
import { BridgeError } from "../src/protocol";
import type { AuthEvent } from "../src/dispatch";
import { buildLoginRequest, buildUsageRequest, expectNoModelFields, mockFetcher } from "./helpers";

const KEY = "sk-synthetic-test";
const QUOTAS_URL = "https://api.synthetic.new/v2/quotas";
const MODELS_URL = "https://api.synthetic.new/openai/v1/models";
const DASHBOARD_URL = "https://dev.synthetic.new/docs/api/overview";
const NOW_MS = 1787011200500;

function usageRequest(overrides: Parameters<typeof buildUsageRequest>[0] = {}) {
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

async function fetchUsage(fetcher: ReturnType<typeof mockFetcher> | ((url: string, init: RequestInit) => Promise<Response>)) {
  return syntheticConnector.fetchUsage({ request: usageRequest(), fetcher, nowMs: NOW_MS });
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

describe("syntheticConnector", () => {
  test("rejects the wrong provider and a missing credential", async () => {
    const fetcher = quotasFetcher({ planWeeklyLimit: { percentRemaining: 50 } });
    await expect(
      syntheticConnector.fetchUsage({ request: usageRequest({ providerId: "other" }), fetcher, nowMs: NOW_MS }),
    ).rejects.toMatchObject({ kind: "invalidProvider" });

    const { credential: _credential, ...missing } = usageRequest();
    await expect(syntheticConnector.fetchUsage({ request: missing, fetcher, nowMs: NOW_MS })).rejects.toMatchObject({
      kind: "missingCredential",
    });
    expect(fetcher.calls).toHaveLength(0);
  });

  test("maps 401 to authRequired", async () => {
    const error = await expectBridgeError(() => fetchUsage(quotasFetcher({ message: "Unauthorized" }, 401)));
    expect(error.kind).toBe("authRequired");
    expect(error.message).not.toContain(KEY);
  });

  test("maps 429 with Retry-After to rateLimited milliseconds", async () => {
    const error = await expectBridgeError(() => fetchUsage(quotasFetcher({ message: "slow down" }, 429, { "retry-after": "30" })));
    expect(error.kind).toBe("rateLimited");
    expect(error.retryAfterMs).toBe(30_000);
  });

  test("maps a non-JSON body to malformedPayload", async () => {
    const fetcher = async () => new Response("not-json{{{{", { status: 200 });
    const error = await expectBridgeError(() => fetchUsage(fetcher));
    expect(error.kind).toBe("malformedPayload");
  });

  test("maps a payload with no usable rows to malformedPayload", async () => {
    const error = await expectBridgeError(() =>
      fetchUsage(quotasFetcher({ subscription: { limit: 500 } })),
    );
    expect(error.kind).toBe("malformedPayload");
  });
});

describe("syntheticAuth", () => {
  test("validates a dashboard key against the models endpoint", async () => {
    const fetcher = mockFetcher({
      [`GET ${MODELS_URL}`]: { status: 200, body: { data: [{ id: "hf:zai-org/GLM-5.1" }] } },
    });

    const events: AuthEvent[] = [];
    const login = buildLoginRequest({ providerId: "synthetic", method: "apiKey", inputs: { apiKey: `  ${KEY}  ` } });
    const result = await loginSynthetic(
      login.method,
      login.inputs ?? {},
      { onEvent: (event) => events.push(event) },
      new AbortController().signal,
      { fetcher },
    );

    expect(syntheticAuth.providerId).toBe("synthetic");
    expect(syntheticAuth.methods).toEqual(["apiKey"]);
    expect(result).toEqual({ credential: { kind: "apiKey", secret: KEY } });
    expect(result.accountLabel).toBeUndefined();
    expect(events).toEqual([
      { type: "openUrl", url: DASHBOARD_URL },
      { type: "pasteHint", detail: "Copy your API key from the Synthetic dashboard" },
      { type: "waiting", detail: "Validating API key..." },
    ]);
    expect(fetcher.calls).toHaveLength(1);
    const call = fetcher.calls[0];
    if (call === undefined) {
      throw new Error("expected a models request");
    }
    expect(call.method).toBe("GET");
    expect(call.url).toBe(MODELS_URL);
    expect(new Headers(call.init.headers).get("authorization")).toBe(`Bearer ${KEY}`);
    expect(call.init.body).toBeUndefined();
  });

  test("rejects an invalid key with authRequired and never returns a credential", async () => {
    const fetcher = mockFetcher({
      [`GET ${MODELS_URL}`]: { status: 401, body: { error: { message: "Invalid API key" } } },
    });
    const error = await expectBridgeError(() =>
      loginSynthetic(
        "apiKey",
        { apiKey: KEY },
        { onEvent: () => {} },
        new AbortController().signal,
        { fetcher },
      ),
    );
    expect(error.kind).toBe("authRequired");
    expect(error.message).not.toContain(KEY);
    expect(fetcher.calls).toHaveLength(1);
  });

  test("rejects an empty key, the wrong method, and a cancelled signal", async () => {
    const fetcher = mockFetcher([]);
    const events: AuthEvent[] = [];
    const live = new AbortController().signal;
    await expect(loginSynthetic("apiKey", { apiKey: "  " }, { onEvent: (event) => events.push(event) }, live, { fetcher })).rejects.toMatchObject({
      kind: "invalidRequest",
    });
    await expect(loginSynthetic("browser", { apiKey: KEY }, { onEvent: () => {} }, live, { fetcher })).rejects.toMatchObject({
      kind: "invalidRequest",
    });

    const controller = new AbortController();
    controller.abort();
    const error = await expectBridgeError(() =>
      syntheticAuth.login("apiKey", { apiKey: KEY }, { onEvent: () => {} }, controller.signal),
    );
    expect(error.kind).toBe("timeout");
    expect(error.message).toContain("cancelled");
    expect(error.message).not.toContain(KEY);
    expect(fetcher.calls).toHaveLength(0);
  });
});

describe("Synthetic wire conformance", () => {
  test.each([[79.9, "ok"], [80, "warning"], [89.9, "warning"], [95, "critical"], [99.9, "critical"], [100, "exhausted"]] as const)("uses wire severity for the weekly window at %s percent used", async (percent, severity) => {
    const response = await fetchUsage(quotasFetcher({ planWeeklyLimit: { percentRemaining: 100 - percent } }));
    expect(response.report.windows).toHaveLength(1);
    expect(response.report.windows[0]?.severity).toBe(severity);
    expectNoModelFields(response.report);
  });
  test("ignores the retired request and USD rows beside the plan weekly limit", async () => {
    const response = await fetchUsage(quotasFetcher({
      rollingFiveHourLimit: { remaining: 500, max: 500, limited: false },
      weeklyTokenLimit: { maxCredits: "$24", remainingCredits: "$12", percentRemaining: 60 },
      planWeeklyLimit: { percentRemaining: 40 },
    }));
    expect(response.report.windows).toHaveLength(1);
    expect(response.report.windows[0]).toMatchObject({
      id: "synthetic:usd:7d",
      label: "Synthetic Credits",
      unit: "percent",
      resolvedFraction: 0.6,
      severity: "ok",
    });
    expect(response.report.windows[0]?.used).toBeUndefined();
    expect(response.report.windows[0]?.limit).toBeUndefined();
  });
});
