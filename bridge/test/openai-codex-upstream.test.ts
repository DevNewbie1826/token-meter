/**
 * Post-switch wire expectations for openai-codex.
 *
 * These tests describe what `lookupConnector("openai-codex").fetchUsage`
 * (the public entry the helper dispatches to) must return after the quota
 * reader becomes the unchanged upstream copy at bridge/upstream/pin.json
 * (v19.8.15, omp/19.8.15). They are built from every answer in
 * bridge/upstream/answers/openai-codex-usage.test.ts.txt plus the entry
 * answer, mapped onto the TokenMeter/1.3.0 wire format.
 *
 * They are expected to fail on the pre-switch hand translation; do not
 * weaken them to make the old reader pass.
 */
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { lookupConnector } from "../src/dispatch";
import "../src/providers/index";
import type { Fetcher } from "../src/connectors/provider-http";
import { BridgeError, MAX_RESPONSE_BYTES } from "../src/protocol";
import type {
  BridgeRequest,
  BridgeSuccessResponse,
  OAuthCredential,
  UsageWindow,
} from "../src/protocol";
import { buildUsageRequest, expectNoModelFields } from "./helpers";

const NOW_MS = 1787011200500;
const ACCESS = "codex-access-switch-unit";
const REFRESH = "codex-refresh-switch-unit";
const ROTATED_ACCESS = "codex-access-rotated-switch";
const ROTATED_REFRESH = "codex-refresh-rotated-switch";
const ACCOUNT_ID = "acct-1";
const TOKEN_URL = "https://auth.openai.com/oauth/token";
const BASE_URL = "https://chatgpt.com/backend-api";
const VERIFIED_ACCESS_URL = `${BASE_URL}/accounts/verified_access`;
const USAGE_URL = `${BASE_URL}/wham/usage`;
const RESET_CREDITS_URL = `${BASE_URL}/wham/rate-limit-reset-credits`;
/** Upstream USER_AGENT comes from the single pin (shim.ts -> pin.json v19.8.15). */
const USER_AGENT = "omp/19.8.15";

const connector = lookupConnector("openai-codex");
if (connector === undefined) {
  throw new Error("openai-codex connector is not registered");
}
const fetchUsage = connector.fetchUsage.bind(connector);

beforeEach(() => {
  // The unchanged upstream reader calls Date.now() for expiry, reset_after and
  // fetchedAt; freeze it to the bridge request clock so every fixture is stable.
  setSystemTime(new Date(NOW_MS));
});

afterEach(() => {
  setSystemTime();
});

type UsageWindowPayload = {
  used_percent?: number;
  limit_window_seconds?: number;
  reset_after_seconds?: number;
  reset_at?: number;
};

type RateLimitPayload = {
  allowed?: boolean;
  limit_reached?: boolean;
  primary_window?: UsageWindowPayload | null;
  secondary_window?: UsageWindowPayload | null;
};

type SparkPayload = {
  limit_name: string | undefined;
  metered_feature: string;
  rate_limit: RateLimitPayload;
};

type UsagePayload = {
  plan_type: string;
  rate_limit: RateLimitPayload | null;
  additional_rate_limits: SparkPayload[] | null;
  credits?: unknown;
  spend_control?: unknown;
  rate_limit_reset_credits?: unknown;
};

const window = (
  used_percent: number,
  limit_window_seconds: number,
  reset_at: number,
): UsageWindowPayload => ({ used_percent, limit_window_seconds, reset_at });

const EXHAUSTED_PLAN: RateLimitPayload = {
  allowed: false,
  limit_reached: true,
  primary_window: window(100, 604800, 2_000_500_000),
  secondary_window: null,
};

const FUNDED = {
  credits: { has_credits: true, unlimited: false, overage_limit_reached: false, balance: "489.25" },
  spend_control: { reached: false },
};

function makePayload(): UsagePayload {
  return {
    plan_type: "pro",
    rate_limit: {
      allowed: true,
      limit_reached: false,
      primary_window: window(4, 17940, 2_000_000_000),
      secondary_window: window(1, 604740, 2_000_500_000),
    },
    additional_rate_limits: [
      {
        limit_name: "GPT-5.3-Codex-Spark" as string | undefined,
        metered_feature: "codex_bengalfox",
        rate_limit: {
          allowed: true,
          limit_reached: false,
          primary_window: window(17, 18000, 2_000_001_000),
          secondary_window: window(61, 604800, 2_000_600_000),
        },
      },
    ],
  };
}

function sparkOf(payload: UsagePayload | ReturnType<typeof makeSpendCapPayload>): SparkPayload {
  const spark = payload.additional_rate_limits?.[0];
  if (spark === undefined) throw new Error("fixture is missing the Spark additional limit");
  return spark;
}

function makeSpendCapPayload(reached: boolean, used: string): {
  plan_type: string;
  rate_limit: null;
  additional_rate_limits: null;
  credits: { has_credits: boolean; unlimited: boolean; overage_limit_reached: boolean; balance: null };
  spend_control: { reached?: boolean; individual_limit: Record<string, unknown> };
} {
  return {
    plan_type: "business",
    rate_limit: null,
    additional_rate_limits: null,
    credits: { has_credits: true, unlimited: false, overage_limit_reached: false, balance: null },
    spend_control: {
      reached,
      individual_limit: {
        unit: "credit",
        limit: "500000",
        used,
        remaining: String(500_000 - Number(used)),
        used_percent: Math.round((Number(used) / 500_000) * 100),
        reset_at: 1_793_491_200,
      },
    },
  };
}

function credential(
  identity: Record<string, string> = { accountId: ACCOUNT_ID },
  access = ACCESS,
): OAuthCredential {
  return {
    kind: "oauth",
    secret: access,
    oauth: {
      access,
      expiresAtMs: NOW_MS + 3_600_000,
      identity,
    },
  };
}

function usageRequest(credentialValue: OAuthCredential = credential()): BridgeRequest {
  return buildUsageRequest({
    providerId: "openai-codex",
    connectorId: "openai-codex",
    credential: credentialValue,
  });
}

type RecordedCall = {
  readonly method: string;
  readonly url: string;
  readonly headers: Headers;
  readonly body: string | undefined;
  readonly signal: AbortSignal | null;
};

type Route = (url: string, init: RequestInit) => Response | undefined;

function makeFetcher(
  defaultBody: unknown,
  route?: Route,
): { readonly fetcher: Fetcher; readonly calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetcher: Fetcher = async (url, init) => {
    const headers = new Headers(init.headers);
    calls.push({
      method: init.method ?? "GET",
      url,
      headers,
      body: typeof init.body === "string" ? init.body : undefined,
      signal: init.signal ?? null,
    });
    const routed = route?.(url, init);
    if (routed !== undefined) return routed;
    return Response.json(defaultBody);
  };
  return { fetcher, calls };
}

async function runUsage(
  payload: unknown,
  options: { baseUrl?: string; route?: Route; credential?: OAuthCredential } = {},
): Promise<{
  readonly response: BridgeSuccessResponse;
  readonly request: BridgeRequest;
  readonly calls: readonly RecordedCall[];
}> {
  const identity: Record<string, string> = { accountId: ACCOUNT_ID };
  if (options.baseUrl !== undefined) identity["baseUrl"] = options.baseUrl;
  const request = usageRequest(options.credential ?? credential(identity));
  const { fetcher, calls } = makeFetcher(payload, options.route);
  const response = await fetchUsage({ request, fetcher, nowMs: NOW_MS });
  return { response, request, calls };
}

function expectEnvelope(response: BridgeSuccessResponse, request: BridgeRequest): void {
  expect(response.schemaVersion).toBe("1.3.0");
  expect(response.requestId).toBe(request.requestId);
  expect(response.providerId).toBe("openai-codex");
  expect(response.connectorId).toBe(request.connectorId);
  expect(response.accountRef).toBe(request.accountRef);
  expect(response.status).toBe("ok");
  expect(response.completedAtMs).toBe(NOW_MS);
  expect(response.report.productKind).toBe("quota");
  expect(response.report.sourceKind).toBe("privateApi");
  expect(response.report.fetchedAtMs).toBe(NOW_MS);
  expect(response.report.connectorVersion).toBe("openai-codex-1");
  expect(Object.keys(response.report).sort()).toEqual([
    "connectorVersion",
    "fetchedAtMs",
    "productKind",
    "sourceKind",
    "windows",
  ]);
  expectNoModelFields(response);
  expect(JSON.stringify(response)).not.toContain(ACCESS);
}

function expectOkEnvelope(response: BridgeSuccessResponse, request: BridgeRequest): void {
  expect(response.refreshedCredential).toBeUndefined();
  expectEnvelope(response, request);
}

function expectUpstreamCalls(
  calls: readonly RecordedCall[],
  expectedUrls: readonly string[],
  expectedAccess = ACCESS,
): void {
  expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual(
    expectedUrls.map((url) => `GET ${url}`),
  );
  for (const call of calls) {
    expect(call.body).toBeUndefined();
    expect(call.headers.get("Authorization")).toBe(`Bearer ${expectedAccess}`);
    expect(call.headers.get("User-Agent")).toBe(USER_AGENT);
    expect(call.headers.get("ChatGPT-Account-Id")).toBe(ACCOUNT_ID);
    expect(call.headers.get("Content-Type")).toBeNull();
    expect(call.signal).toBeInstanceOf(AbortSignal);
  }
}

function windowById(response: BridgeSuccessResponse, id: string): UsageWindow {
  const matches = response.report.windows.filter((entry) => entry.id === id);
  expect(matches).toHaveLength(1);
  const only = matches[0];
  if (only === undefined) throw new Error(`missing window ${id}`);
  return only;
}

function expectMainWindows(
  response: BridgeSuccessResponse,
  extraIds: readonly string[] = [],
): void {
  expect(response.report.windows.map((entry) => entry.id)).toEqual([
    "openai-codex:primary",
    "openai-codex:secondary",
    "openai-codex:spark:primary",
    "openai-codex:spark:secondary",
    ...extraIds,
  ]);
  const primary = windowById(response, "openai-codex:primary");
  expect(primary).toMatchObject({
    label: "5 hours",
    unit: "percent",
    severity: "ok",
    used: 4,
    limit: 100,
    resetsAtMs: 2_000_000_000_000,
  });
  expect(primary.resolvedFraction).toBeCloseTo(0.04, 9);

  const secondary = windowById(response, "openai-codex:secondary");
  expect(secondary).toMatchObject({
    label: "7 days",
    unit: "percent",
    severity: "ok",
    used: 1,
    limit: 100,
    resetsAtMs: 2_000_500_000_000,
  });
  expect(secondary.resolvedFraction).toBeCloseTo(0.01, 9);

  const sparkPrimary = windowById(response, "openai-codex:spark:primary");
  expect(sparkPrimary).toMatchObject({
    label: "5 hours (Spark)",
    unit: "percent",
    severity: "ok",
    used: 17,
    limit: 100,
    resetsAtMs: 2_000_001_000_000,
  });
  expect(sparkPrimary.resolvedFraction).toBeCloseTo(0.17, 9);

  const sparkSecondary = windowById(response, "openai-codex:spark:secondary");
  expect(sparkSecondary).toMatchObject({
    label: "7 days (Spark)",
    unit: "percent",
    severity: "ok",
    used: 61,
    limit: 100,
    resetsAtMs: 2_000_600_000_000,
  });
  expect(sparkSecondary.resolvedFraction).toBeCloseTo(0.61, 9);
}

async function bridgeErrorFrom(action: () => Promise<unknown>): Promise<BridgeError> {
  try {
    await action();
  } catch (error) {
    if (error instanceof BridgeError) return error;
    throw new Error(`expected BridgeError, got ${String(error)}`);
  }
  throw new Error("expected BridgeError but the action succeeded");
}

describe("openai-codex post-switch upstream answers", () => {
  test("upstream entry answer: emits main windows and the Spark additional rows", async () => {
    const { response, request, calls } = await runUsage(makePayload());
    expectOkEnvelope(response, request);
    expectUpstreamCalls(calls, [VERIFIED_ACCESS_URL, USAGE_URL]);
    expectMainWindows(response);
    for (const entry of response.report.windows) {
      expect(entry.resetCredits).toBeUndefined();
    }
  });

  for (const status of [200, 500] as const) {
    test(`reports usage without letting a failed entitlement request hide it (${status})`, async () => {
      const programs = [{ program: "cyber", state: "active", grants: [{ level: "tac1" }] }];
      const { response, request, calls } = await runUsage(makePayload(), {
        baseUrl: `${BASE_URL}/codex/responses`,
        route: (url) =>
          url.endsWith("/accounts/verified_access")
            ? Response.json({ programs }, { status })
            : undefined,
      });
      expectOkEnvelope(response, request);
      expectUpstreamCalls(calls, [VERIFIED_ACCESS_URL, USAGE_URL]);
      expectMainWindows(response);
      // daybreak access has no bridge 1.3.0 surface and must not leak into the wire.
      expect(JSON.stringify(response)).not.toContain("daybreak");
      expect(JSON.stringify(response)).not.toContain("cyber");
    });
  }

  test("treats bengalfox codename as spark even without explicit limit_name", async () => {
    const payload = makePayload();
    sparkOf(payload).limit_name = undefined;
    const { response, request, calls } = await runUsage(payload);
    expectOkEnvelope(response, request);
    expectUpstreamCalls(calls, [VERIFIED_ACCESS_URL, USAGE_URL]);
    expectMainWindows(response);
  });

  test("returns rows when only additional_rate_limits are present", async () => {
    const { response, request, calls } = await runUsage({ ...makePayload(), rate_limit: null });
    expectOkEnvelope(response, request);
    expectUpstreamCalls(calls, [VERIFIED_ACCESS_URL, USAGE_URL]);
    expect(response.report.windows.map((entry) => entry.id)).toEqual([
      "openai-codex:spark:primary",
      "openai-codex:spark:secondary",
    ]);
    const sparkPrimary = windowById(response, "openai-codex:spark:primary");
    expect(sparkPrimary).toMatchObject({ label: "5 hours (Spark)", used: 17, limit: 100, severity: "ok" });
    expect(sparkPrimary.resolvedFraction).toBeCloseTo(0.17, 9);
    expect(windowById(response, "openai-codex:spark:secondary")).toMatchObject({
      label: "7 days (Spark)",
      used: 61,
      limit: 100,
      severity: "ok",
    });
  });

  test("keeps an explicitly allowed team window at 100% as wire-exhausted", async () => {
    const payload = makePayload();
    payload.plan_type = "team";
    const rateLimit = payload.rate_limit;
    if (rateLimit === null || rateLimit.secondary_window === null || rateLimit.secondary_window === undefined) {
      throw new Error("fixture is missing the secondary window");
    }
    rateLimit.secondary_window.used_percent = 100;
    const { response, request, calls } = await runUsage(payload);
    expectOkEnvelope(response, request);
    expectUpstreamCalls(calls, [VERIFIED_ACCESS_URL, USAGE_URL]);
    // Upstream status is "warning" because allowed=true/limit_reached=false,
    // but TokenMeter/1.3.0 requires severity to match fraction (Swift rejects
    // "inconsistent severity"), so 100% stays exhausted on the wire.
    const secondary = windowById(response, "openai-codex:secondary");
    expect(secondary).toMatchObject({ resolvedFraction: 1, used: 100, limit: 100, severity: "exhausted" });
    expect(JSON.stringify(response)).not.toContain("team");
  });

  test("keeps a window with headroom usable when the account flag is set", async () => {
    const payload = makePayload();
    if (payload.rate_limit === null) throw new Error("fixture is missing rate_limit");
    payload.rate_limit.limit_reached = true;
    const { response, request, calls } = await runUsage(payload);
    expectOkEnvelope(response, request);
    expectUpstreamCalls(calls, [VERIFIED_ACCESS_URL, USAGE_URL]);
    const primary = windowById(response, "openai-codex:primary");
    expect(primary.resolvedFraction).toBeCloseTo(0.04, 9);
    expect(primary.severity).toBe("ok");
  });

  test("keeps each Spark window independent of the shared meter flag", async () => {
    const payload = makePayload();
    const spark = sparkOf(payload).rate_limit;
    spark.limit_reached = true;
    if (spark.secondary_window === null || spark.secondary_window === undefined) {
      throw new Error("fixture is missing Spark secondary");
    }
    spark.secondary_window.used_percent = 100;
    const { response, request, calls } = await runUsage(payload);
    expectOkEnvelope(response, request);
    expectUpstreamCalls(calls, [VERIFIED_ACCESS_URL, USAGE_URL]);
    expect(windowById(response, "openai-codex:spark:primary")).toMatchObject({
      used: 17,
      severity: "ok",
    });
    expect(windowById(response, "openai-codex:spark:secondary")).toMatchObject({
      resolvedFraction: 1,
      severity: "exhausted",
    });
  });

  test("keeps plan credit overage on the wire as the same wire severity", async () => {
    const spark = { ...sparkOf(makePayload()), rate_limit: EXHAUSTED_PLAN };
    const { response, request, calls } = await runUsage({
      ...makePayload(),
      rate_limit: EXHAUSTED_PLAN,
      additional_rate_limits: [spark],
      ...FUNDED,
    });
    expectOkEnvelope(response, request);
    expectUpstreamCalls(calls, [VERIFIED_ACCESS_URL, USAGE_URL]);
    expect(response.report.windows.map((entry) => entry.id)).toEqual([
      "openai-codex:primary",
      "openai-codex:spark:primary",
    ]);
    // Upstream marks the plan window "warning" through credit overage metadata;
    // wire severity still has to match 100% -> exhausted. Spark stays exhausted.
    expect(windowById(response, "openai-codex:primary")).toMatchObject({
      label: "7 days",
      resolvedFraction: 1,
      used: 100,
      limit: 100,
      severity: "exhausted",
    });
    expect(windowById(response, "openai-codex:spark:primary")).toMatchObject({
      label: "7 days (Spark)",
      resolvedFraction: 1,
      used: 100,
      limit: 100,
      severity: "exhausted",
    });
  });

  for (const [name, credits, spendControl] of [
    ["no credit balance", { has_credits: false, balance: "0" }, undefined],
    ["overage cap hit", { has_credits: true, overage_limit_reached: true, balance: "12" }, undefined],
    ["spend control tripped", { has_credits: true, balance: "12" }, { reached: true }],
  ] as const) {
    test(`keeps a plan-exhausted account blocked with ${name}`, async () => {
      const { response, request, calls } = await runUsage({
        ...makePayload(),
        rate_limit: EXHAUSTED_PLAN,
        credits,
        spend_control: spendControl,
      });
      expectOkEnvelope(response, request);
      expectUpstreamCalls(calls, [VERIFIED_ACCESS_URL, USAGE_URL]);
      expect(windowById(response, "openai-codex:primary")).toMatchObject({
        resolvedFraction: 1,
        used: 100,
        limit: 100,
        severity: "exhausted",
      });
    });
  }

  test("keeps a refused account blocked when the denial is not plan exhaustion", async () => {
    const rateLimit = {
      ...EXHAUSTED_PLAN,
      limit_reached: false,
      primary_window: window(12, 604800, 2_000_500_000),
    };
    const { response, request, calls } = await runUsage({
      ...makePayload(),
      rate_limit: rateLimit,
      ...FUNDED,
    });
    expectOkEnvelope(response, request);
    expectUpstreamCalls(calls, [VERIFIED_ACCESS_URL, USAGE_URL]);
    const primary = windowById(response, "openai-codex:primary");
    expect(primary).toMatchObject({
      label: "7 days",
      used: 12,
      limit: 100,
      severity: "ok",
      resetsAtMs: 2_000_500_000_000,
    });
    expect(primary.resolvedFraction).toBeCloseTo(0.12, 9);
  });

  for (const [name, reached, used, severity] of [
    ["under the cap", false, "663.0780472755432", "ok"],
    ["at the cap", true, "500000", "exhausted"],
    ["reached below 100%", true, "450000", "warning"],
  ] as const) {
    test(`reports a credit-billed seat's spend cap ${name} as credits`, async () => {
      const { response, request, calls } = await runUsage(makeSpendCapPayload(reached, used));
      expectOkEnvelope(response, request);
      expectUpstreamCalls(calls, [VERIFIED_ACCESS_URL, USAGE_URL]);
      expect(response.report.windows.map((entry) => entry.id)).toEqual(["openai-codex:spend-cap"]);
      const cap = windowById(response, "openai-codex:spend-cap");
      expect(cap).toMatchObject({
        label: "Spend cap",
        unit: "credits",
        used: Number(used),
        limit: 500_000,
        severity,
        resetsAtMs: 1_793_491_200_000,
      });
      expect(cap.resolvedFraction).toBeCloseTo(Number(used) / 500_000, 9);
      // The upstream backend verdict "reached" reads exhausted at 90%, but the
      // wire severity must follow the fraction (warning at 0.9).
      expect(JSON.stringify(response)).not.toContain("business");
    });
  }

  test("shows a spend cap alongside plan windows in upstream order", async () => {
    const { response, request, calls } = await runUsage({
      ...makePayload(),
      spend_control: makeSpendCapPayload(true, "500000").spend_control,
    });
    expectOkEnvelope(response, request);
    expectUpstreamCalls(calls, [VERIFIED_ACCESS_URL, USAGE_URL]);
    expectMainWindows(response, ["openai-codex:spend-cap"]);
    expect(windowById(response, "openai-codex:spend-cap")).toMatchObject({
      label: "Spend cap",
      unit: "credits",
      used: 500_000,
      limit: 500_000,
      resolvedFraction: 1,
      severity: "exhausted",
      resetsAtMs: 1_793_491_200_000,
    });
  });

  test("leaves an omitted spend-cap verdict to the counters", async () => {
    const payload = makeSpendCapPayload(false, "500000");
    delete payload.spend_control.reached;
    const { response, request, calls } = await runUsage(payload);
    expectOkEnvelope(response, request);
    expectUpstreamCalls(calls, [VERIFIED_ACCESS_URL, USAGE_URL]);
    expect(response.report.windows.map((entry) => entry.id)).toEqual(["openai-codex:spend-cap"]);
    expect(windowById(response, "openai-codex:spend-cap")).toMatchObject({
      label: "Spend cap",
      unit: "credits",
      used: 500_000,
      limit: 500_000,
      resolvedFraction: 1,
      severity: "exhausted",
    });
  });

  for (const [name, shape] of [
    ["full counters", (cap: Record<string, unknown>) => cap],
    [
      "only remaining: 0",
      (cap: Record<string, unknown>) => ({ unit: cap["unit"], remaining: "0" }),
    ],
  ] as const) {
    test(`does not let credits cover plan overage when the spend cap has ${name} and the verdict is omitted`, async () => {
      const { reached: _omitted, ...rest } = makeSpendCapPayload(false, "500000").spend_control;
      const spendControl = {
        ...rest,
        individual_limit: shape(rest.individual_limit),
      };
      const { response, request, calls } = await runUsage({
        ...makePayload(),
        rate_limit: EXHAUSTED_PLAN,
        credits: FUNDED.credits,
        spend_control: spendControl,
      });
      expectOkEnvelope(response, request);
      expectUpstreamCalls(calls, [VERIFIED_ACCESS_URL, USAGE_URL]);
      expect(response.report.windows.map((entry) => entry.id)).toEqual([
        "openai-codex:primary",
        "openai-codex:spark:primary",
        "openai-codex:spark:secondary",
        "openai-codex:spend-cap",
      ]);
      expect(windowById(response, "openai-codex:primary")).toMatchObject({
        resolvedFraction: 1,
        severity: "exhausted",
      });
      const cap = windowById(response, "openai-codex:spend-cap");
      expect(cap).toMatchObject({
        label: "Spend cap",
        unit: "credits",
        resolvedFraction: 1,
        severity: "exhausted",
      });
      if (name === "full counters") {
        expect(cap).toMatchObject({ used: 500_000, limit: 500_000, resetsAtMs: 1_793_491_200_000 });
      } else {
        // Only remaining=0 is readable; never invent used=0 or limit=0.
        expect("used" in cap).toBe(false);
        expect("limit" in cap).toBe(false);
      }
    });
  }

  const credit = (n: number, status: string, expiresAt: string) => ({
    id: `RateLimitResetCredit_${n}`,
    status,
    granted_at: "2025-01-15T00:00:00Z",
    expires_at: expiresAt,
  });

  for (const [name, block, resets, expectedCount, listCalls] of [
    ["no saved resets block", undefined, undefined, undefined, 0],
    ["available_count 0", { available_count: 0 }, undefined, 0, 0],
    ["an empty detail list", { available_count: 1 }, { available_count: 1, credits: [] }, 1, 1],
    [
      "available credits (redeemed ones filtered)",
      { available_count: 2 },
      {
        available_count: 2,
        credits: [
          credit(1, "available", "2025-02-14T00:00:00Z"),
          credit(2, "available", "2025-02-19T00:00:00Z"),
          credit(3, "redeemed", "2025-01-31T00:00:00Z"),
        ],
      },
      2,
      1,
    ],
  ] as const) {
    test(`reports resetCredits for ${name}`, async () => {
      const payload = {
        ...makePayload(),
        ...(block !== undefined ? { rate_limit_reset_credits: block } : {}),
      };
      const { response, request, calls } = await runUsage(payload, {
        route: (url) =>
          url.includes("rate-limit-reset-credits") ? Response.json(resets) : undefined,
      });
      expectOkEnvelope(response, request);
      const expectedUrls = [VERIFIED_ACCESS_URL, USAGE_URL];
      if (listCalls > 0) expectedUrls.push(RESET_CREDITS_URL);
      expectUpstreamCalls(calls, expectedUrls);
      expect(calls.filter((call) => call.url.includes("rate-limit-reset-credits"))).toHaveLength(
        listCalls,
      );
      const primary = windowById(response, "openai-codex:primary");
      if (expectedCount === undefined) {
        expect(primary.resetCredits).toBeUndefined();
      } else {
        expect(primary.resetCredits).toBe(expectedCount);
      }
      for (const entry of response.report.windows.filter(
        (windowEntry) => windowEntry.id !== "openai-codex:primary",
      )) {
        expect(entry.resetCredits).toBeUndefined();
      }
      const serialized = JSON.stringify(response);
      expect(serialized).not.toContain("RateLimitResetCredit_");
      expect(serialized).not.toContain("2025-02-14T00:00:00Z");
    });
  }

  for (const baseUrl of ["http://127.0.0.1:8787/v1", "https://chatgpt.com"] as const) {
    test(`resolves account endpoints on chatgpt.com/backend-api for baseUrl ${baseUrl}`, async () => {
      const { response, request, calls } = await runUsage(makePayload(), { baseUrl });
      expectOkEnvelope(response, request);
      expectUpstreamCalls(calls, [VERIFIED_ACCESS_URL, USAGE_URL]);
      expectMainWindows(response);
    });
  }

  test("keeps Spark rows separate from the chat meter on the wire", async () => {
    const { response, request, calls } = await runUsage(makePayload());
    expectOkEnvelope(response, request);
    expectUpstreamCalls(calls, [VERIFIED_ACCESS_URL, USAGE_URL]);
    const ids = response.report.windows.map((entry) => entry.id);
    expect(ids.filter((id) => id.includes("spark"))).toEqual([
      "openai-codex:spark:primary",
      "openai-codex:spark:secondary",
    ]);
    expect(ids.filter((id) => id === "openai-codex:primary" || id === "openai-codex:secondary")).toEqual([
      "openai-codex:primary",
      "openai-codex:secondary",
    ]);
  });
});

describe("openai-codex post-switch wire constraints", () => {
  test("keeps an unreadable window without inventing zero", async () => {
    const { response, request, calls } = await runUsage({
      rate_limit: {
        allowed: true,
        limit_reached: false,
        primary_window: window(5, 18000, 2_000_000_000),
        secondary_window: { reset_after_seconds: 600 },
      },
    });
    expectOkEnvelope(response, request);
    expectUpstreamCalls(calls, [VERIFIED_ACCESS_URL, USAGE_URL]);
    const primary = windowById(response, "openai-codex:primary");
    expect(primary.resolvedFraction).toBeCloseTo(0.05, 9);
    const secondary = windowById(response, "openai-codex:secondary");
    expect(secondary).toMatchObject({
      label: "Secondary window",
      unit: "percent",
      severity: "unknown",
      resetsAtMs: NOW_MS + 600_000,
    });
    expect("resolvedFraction" in secondary).toBe(false);
    expect("used" in secondary).toBe(false);
    expect("limit" in secondary).toBe(false);
    expect("remaining" in secondary).toBe(false);
  });

  for (const [status, kind] of [
    [401, "authRequired"],
    [403, "permissionDenied"],
    [503, "upstreamError"],
  ] as const) {
    test(`maps HTTP ${status} to typed ${kind} without leaking the access token`, async () => {
      const { fetcher, calls } = makeFetcher({}, () => new Response("{}", { status }));
      const error = await bridgeErrorFrom(() => fetchUsage({ request: usageRequest(), fetcher, nowMs: NOW_MS }));
      expect(error.kind).toBe(kind);
      expect(error.message).not.toContain(ACCESS);
      expect(error.refreshedCredential).toBeUndefined();
      expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
        `GET ${VERIFIED_ACCESS_URL}`,
        `GET ${USAGE_URL}`,
      ]);
    });
  }

  test("maps 429 with Retry-After to rateLimited with retryAfterMs", async () => {
    const { fetcher, calls } = makeFetcher(makePayload(), (url) =>
      url === USAGE_URL
        ? new Response("{}", { status: 429, headers: { "retry-after": "30" } })
        : undefined,
    );
    const request = usageRequest();
    const error = await bridgeErrorFrom(() => fetchUsage({ request, fetcher, nowMs: NOW_MS }));
    expect(error.kind).toBe("rateLimited");
    expect(error.retryAfterMs).toBe(30_000);
    expect(error.message).not.toContain(ACCESS);
    expect(calls.map((call) => call.url)).toEqual([VERIFIED_ACCESS_URL, USAGE_URL]);
  });

  test("maps a non-JSON usage body to malformedPayload", async () => {
    const { fetcher, calls } = makeFetcher(makePayload(), (url) =>
      url === USAGE_URL
        ? new Response("not-json{", { status: 200, headers: { "Content-Type": "application/json" } })
        : undefined,
    );
    const error = await bridgeErrorFrom(() =>
      fetchUsage({ request: usageRequest(), fetcher, nowMs: NOW_MS }),
    );
    expect(error.kind).toBe("malformedPayload");
    expect(error.message).not.toContain(ACCESS);
    expect(calls.map((call) => call.url)).toEqual([VERIFIED_ACCESS_URL, USAGE_URL]);
  });

  test("maps a network failure to transport and redacts the access token", async () => {
    const { fetcher, calls } = makeFetcher(makePayload(), (url) => {
      if (url === USAGE_URL) throw new Error(`network rejected ${ACCESS}`);
      return undefined;
    });
    const error = await bridgeErrorFrom(() =>
      fetchUsage({ request: usageRequest(), fetcher, nowMs: NOW_MS }),
    );
    expect(error.kind).toBe("transport");
    expect(error.message).not.toContain(ACCESS);
    expect(JSON.stringify({ kind: error.kind, message: error.message })).not.toContain(ACCESS);
    expect(calls.map((call) => call.url)).toEqual([VERIFIED_ACCESS_URL, USAGE_URL]);
  });

  test("maps an aborted request to timeout", async () => {
    const { fetcher, calls } = makeFetcher(makePayload(), (url) => {
      if (url === USAGE_URL) throw new DOMException("The operation was aborted", "AbortError");
      return undefined;
    });
    const error = await bridgeErrorFrom(() =>
      fetchUsage({ request: usageRequest(), fetcher, nowMs: NOW_MS }),
    );
    expect(error.kind).toBe("timeout");
    expect(error.message).not.toContain(ACCESS);
    expect(calls.map((call) => call.url)).toEqual([VERIFIED_ACCESS_URL, USAGE_URL]);
  });

  test("maps a report without usable rows to noData", async () => {
    const { fetcher, calls } = makeFetcher({ plan_type: "pro", rate_limit: null });
    const error = await bridgeErrorFrom(() =>
      fetchUsage({ request: usageRequest(), fetcher, nowMs: NOW_MS }),
    );
    expect(error.kind).toBe("noData");
    expect(calls.map((call) => call.url)).toEqual([VERIFIED_ACCESS_URL, USAGE_URL]);
  });

  test("refuses a login the unchanged reader cannot use without making a request", async () => {
    const credentialValue: OAuthCredential = {
      kind: "oauth",
      secret: "",
      oauth: { access: "", expiresAtMs: NOW_MS + 3_600_000, identity: { accountId: ACCOUNT_ID } },
    };
    const { fetcher, calls } = makeFetcher(makePayload());
    const error = await bridgeErrorFrom(() =>
      fetchUsage({ request: usageRequest(credentialValue), fetcher, nowMs: NOW_MS }),
    );
    expect(error.kind).toBe("authRequired");
    expect(calls).toHaveLength(0);
  });

  test("a failed call that carries no limits stays silent", async () => {
    const payload = { ...makePayload(), rate_limit_reset_credits: { available_count: 2 } };
    const { response, request, calls } = await runUsage(payload, {
      route: (url) => {
        if (url.endsWith("/accounts/verified_access")) return new Response("", { status: 503 });
        if (url.includes("rate-limit-reset-credits")) return new Response("", { status: 500 });
        return undefined;
      },
    });
    expectOkEnvelope(response, request);
    expectUpstreamCalls(calls, [VERIFIED_ACCESS_URL, USAGE_URL, RESET_CREDITS_URL]);
    expectMainWindows(response);
    expect(windowById(response, "openai-codex:primary").resetCredits).toBe(2);
  });

  test("an extra call without limits never decides the failure reason", async () => {
    const { fetcher, calls } = makeFetcher(makePayload(), (url) =>
      url.endsWith("/accounts/verified_access")
        ? new Response("", { status: 429, headers: { "retry-after": "120" } })
        : new Response("", { status: 503 }),
    );
    const error = await bridgeErrorFrom(() =>
      fetchUsage({ request: usageRequest(), fetcher, nowMs: NOW_MS }),
    );
    expect(error.kind).toBe("upstreamError");
    expect(error.retryAfterMs).toBeUndefined();
    expect(error.message).not.toContain(ACCESS);
    expect(calls.map((call) => call.url)).toEqual([VERIFIED_ACCESS_URL, USAGE_URL]);
  });

  test("drops upstream raw payloads and metadata so the response stays small", async () => {
    const payload = { ...makePayload(), blob: "x".repeat(3 * 1024 * 1024), plan_type: "pro" };
    const { response, request, calls } = await runUsage(payload);
    expectOkEnvelope(response, request);
    expectUpstreamCalls(calls, [VERIFIED_ACCESS_URL, USAGE_URL]);
    const serialized = JSON.stringify(response);
    expect(serialized.length).toBeLessThan(MAX_RESPONSE_BYTES);
    expect(serialized.length).toBeLessThan(10_000);
    expect(serialized).not.toContain("blob");
    expect(serialized).not.toContain("metadata");
  });
});

describe("openai-codex post-switch token rotation", () => {
  test("pre-rotates before the verified-access and usage calls and returns refreshedCredential", async () => {
    const rotatingCredential: OAuthCredential = {
      kind: "oauth",
      secret: ACCESS,
      oauth: {
        access: ACCESS,
        refresh: REFRESH,
        refreshEndpoint: TOKEN_URL,
        identity: { accountId: ACCOUNT_ID },
      },
    };
    const { fetcher, calls } = makeFetcher(makePayload(), (url, init) =>
      url === TOKEN_URL && init.method === "POST"
        ? Response.json({
            access_token: ROTATED_ACCESS,
            refresh_token: ROTATED_REFRESH,
            expires_in: 3600,
          })
        : undefined,
    );
    const request = usageRequest(rotatingCredential);
    const response = await fetchUsage({ request, fetcher, nowMs: NOW_MS });
    expectEnvelope(response, request);
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `POST ${TOKEN_URL}`,
      `GET ${VERIFIED_ACCESS_URL}`,
      `GET ${USAGE_URL}`,
    ]);
    expect(calls[0]?.headers.get("Content-Type")).toBe("application/x-www-form-urlencoded");
    expect(new URLSearchParams(calls[0]?.body ?? "")).toEqual(
      new URLSearchParams({
        grant_type: "refresh_token",
        client_id: "app_EMoamEEZ73f0CkXaXp7hrann",
        refresh_token: REFRESH,
      }),
    );
    for (const call of calls.slice(1)) {
      expect(call.headers.get("Authorization")).toBe(`Bearer ${ROTATED_ACCESS}`);
      expect(call.headers.get("User-Agent")).toBe(USER_AGENT);
      expect(call.headers.get("ChatGPT-Account-Id")).toBe(ACCOUNT_ID);
    }
    expect(response.refreshedCredential).toMatchObject({
      kind: "oauth",
      secret: ROTATED_ACCESS,
      oauth: {
        access: ROTATED_ACCESS,
        refresh: ROTATED_REFRESH,
        expiresAtMs: NOW_MS + 3_600_000,
        refreshEndpoint: TOKEN_URL,
        identity: { accountId: ACCOUNT_ID },
      },
    });
    expect(JSON.stringify(response)).not.toContain(REFRESH);
  });

  test("rotates once and retries once after a mid-flow 401", async () => {
    let usageAttempt = 0;
    const { fetcher, calls } = makeFetcher(makePayload(), (url, init) => {
      if (url === TOKEN_URL && init.method === "POST") {
        return Response.json({
          access_token: ROTATED_ACCESS,
          refresh_token: ROTATED_REFRESH,
          expires_in: 3600,
        });
      }
      if (url === USAGE_URL && ++usageAttempt === 1) {
        return new Response("{}", { status: 401 });
      }
      return undefined;
    });
    const credentialValue: OAuthCredential = {
      kind: "oauth",
      secret: ACCESS,
      oauth: {
        access: ACCESS,
        refresh: REFRESH,
        refreshEndpoint: TOKEN_URL,
        expiresAtMs: NOW_MS + 3_600_000,
        identity: { accountId: ACCOUNT_ID },
      },
    };
    const request = usageRequest(credentialValue);
    const response = await fetchUsage({ request, fetcher, nowMs: NOW_MS });
    expectEnvelope(response, request);
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `GET ${VERIFIED_ACCESS_URL}`,
      `GET ${USAGE_URL}`,
      `POST ${TOKEN_URL}`,
      `GET ${VERIFIED_ACCESS_URL}`,
      `GET ${USAGE_URL}`,
    ]);
    expect(calls[0]?.headers.get("Authorization")).toBe(`Bearer ${ACCESS}`);
    expect(calls[1]?.headers.get("Authorization")).toBe(`Bearer ${ACCESS}`);
    expect(calls[3]?.headers.get("Authorization")).toBe(`Bearer ${ROTATED_ACCESS}`);
    expect(calls[4]?.headers.get("Authorization")).toBe(`Bearer ${ROTATED_ACCESS}`);
    expect(response.refreshedCredential).toMatchObject({
      kind: "oauth",
      secret: ROTATED_ACCESS,
      oauth: { access: ROTATED_ACCESS, refresh: ROTATED_REFRESH, identity: { accountId: ACCOUNT_ID } },
    });
    expect(response.report.windows).toHaveLength(4);
  });
});
