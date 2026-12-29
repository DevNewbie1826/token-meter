/**
 * Cursor provider answers AFTER the quota reader becomes the unchanged
 * upstream copy (bridge/upstream/copies/packages/ai/src/usage/cursor.ts).
 *
 * Most cases come from the pinned upstream answers
 * (bridge/upstream/answers/cursor-usage.test.ts.txt), the failures are our
 * own. All go through the entry that the helper calls. The addresses are the
 * real ones, no request leaves the test; accounts and tokens are invented.
 */
import { describe, expect, test } from "bun:test";
import type { Fetcher } from "../src/connectors/provider-http";
import { BridgeError } from "../src/protocol";
import type { BridgeCredential, BridgeRequest, BridgeSuccessResponse } from "../src/protocol";
import { cursorConnector } from "../src/providers/cursor";
import { buildUsageRequest } from "./helpers";
import type { UsageRequestOverrides } from "./helpers";

const NOW_MS = 1787011200500;
const AUTH_USAGE_URL = "https://api2.cursor.sh/auth/usage";
const USAGE_SUMMARY_URL = "https://cursor.com/api/usage-summary";
const GET_PLAN_INFO_URL = "https://api2.cursor.sh/aiserver.v1.DashboardService/GetPlanInfo";
const GET_ME_URL = "https://api2.cursor.sh/aiserver.v1.DashboardService/GetMe";
const GET_CURRENT_PERIOD_USAGE_URL =
  "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage";

const WEEK_SECONDS = 7 * 24 * 60 * 60;
const JUL_1_MS = Date.parse("2026-07-01T00:00:00.000Z");
const AUG_1_MS = Date.parse("2026-08-01T00:00:00.000Z");
const AUG_20_MS = Date.parse("2026-08-20T00:00:00.000Z");
const AUG_23_MS = Date.parse("2026-08-23T01:19:45.000Z");
const SEP_1_MS = Date.parse("2026-09-01T00:00:00.000Z");
const SEP_8_MS = Date.parse("2026-09-08T08:00:31.000Z");
const BILLING_END_MS = Date.parse("2026-09-10T00:00:00.000Z");
const BILLING_END_ISO = "2026-09-10T00:00:00.000Z";
const SUMMARY_END_MS = Date.parse("2026-09-11T00:00:00.000Z");
const SUMMARY_END_ISO = "2026-09-11T00:00:00.000Z";
const WEEK_END_MS = Date.parse("2026-09-18T00:00:00.000Z");

function cursorJwt(sub: string): string {
  const payload = Buffer.from(JSON.stringify({ sub })).toString("base64url");
  return `eyJhbGciOiJSUzI1NiJ9.${payload}.invented-signature`;
}

const OAUTH_TOKEN = cursorJwt("auth0|user_123");
const WEEKLY_TOKEN = cursorJwt("grok|user_456");
const UNIFIED_TOKEN = cursorJwt("github|1245379");

function bearerCredential(secret: string): BridgeCredential {
  return { kind: "bearer", secret };
}

function oauthCredential(access: string, identity?: Readonly<Record<string, string>>): BridgeCredential {
  return {
    kind: "oauth",
    secret: access,
    oauth: {
      access,
      expiresAtMs: NOW_MS + 3_600_000,
      ...(identity !== undefined ? { identity } : {}),
    },
  };
}

function cursorRequest(credential: BridgeCredential, overrides: UsageRequestOverrides = {}): BridgeRequest {
  return buildUsageRequest({ providerId: "cursor", connectorId: "cursor", ...overrides, credential });
}

type RecordedCall = {
  readonly method: string;
  readonly url: string;
  readonly headers: Headers;
  readonly body: string | undefined;
};

type Responder = (call: RecordedCall) => Response | Promise<Response>;
type Routes = Readonly<Record<string, Responder>>;

function jsonResponse(body: unknown, init?: ResponseInit): Responder {
  return () => Response.json(body, init);
}

function textResponse(body: string, init?: ResponseInit): Responder {
  return () => new Response(body, init);
}

function recorder(routes: Routes): { readonly fetch: Fetcher; readonly calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetch: Fetcher = async (url, init) => {
    const method = init.method ?? "GET";
    const call: RecordedCall = {
      method,
      url,
      headers: new Headers(init.headers),
      body: typeof init.body === "string" ? init.body : undefined,
    };
    calls.push(call);
    const responder = routes[`${method} ${url}`];
    if (responder === undefined) {
      throw new Error(`unexpected cursor request ${method} ${url}`);
    }
    return await responder(call);
  };
  return { fetch, calls };
}

async function runCursor(
  fetch: Fetcher,
  credential: BridgeCredential,
  overrides: UsageRequestOverrides = {},
): Promise<BridgeSuccessResponse> {
  return await cursorConnector.fetchUsage({
    request: cursorRequest(credential, overrides),
    fetcher: fetch,
    nowMs: NOW_MS,
  });
}

async function errorFrom(
  fetch: Fetcher,
  credential: BridgeCredential,
  overrides: UsageRequestOverrides = {},
): Promise<BridgeError> {
  try {
    await runCursor(fetch, credential, overrides);
  } catch (error) {
    if (error instanceof BridgeError) {
      return error;
    }
    throw error;
  }
  throw new Error("expected BridgeError but cursor usage succeeded");
}

type OAuthRouteOptions = {
  readonly authUsage?: unknown;
  readonly summary?: unknown;
  readonly summaryResponder?: Responder;
  readonly planInfo?: unknown;
  readonly profile?: unknown;
  readonly planInfoResponder?: Responder;
  readonly profileResponder?: Responder;
  readonly currentPeriod?: Responder;
};

function oauthRoutes(options: OAuthRouteOptions = {}): Routes {
  const routes: Record<string, Responder> = {
    [`GET ${AUTH_USAGE_URL}`]: jsonResponse(options.authUsage !== undefined ? options.authUsage : {}),
    [`GET ${USAGE_SUMMARY_URL}`]:
      options.summaryResponder ?? jsonResponse(options.summary !== undefined ? options.summary : {}),
    [`POST ${GET_PLAN_INFO_URL}`]:
      options.planInfoResponder ?? jsonResponse(options.planInfo !== undefined ? options.planInfo : { planInfo: { planName: "Pro" } }),
    [`POST ${GET_ME_URL}`]: options.profileResponder ?? jsonResponse(options.profile !== undefined ? options.profile : {}),
  };
  if (options.currentPeriod !== undefined) {
    routes[`POST ${GET_CURRENT_PERIOD_USAGE_URL}`] = options.currentPeriod;
  }
  return routes;
}

type WeeklyRouteOptions = {
  readonly weekEnd: number;
  readonly summaryEnd?: string;
  readonly onDemand?: unknown;
  readonly currentPeriod: Responder;
};

function weeklyPlanRoutes(options: WeeklyRouteOptions): Routes {
  return oauthRoutes({
    authUsage: { "gpt-4": { numRequests: 0, maxRequestUsage: null } },
    summary: {
      billingCycleEnd: options.summaryEnd ?? SUMMARY_END_ISO,
      membershipType: "premium",
      individualUsage: {
        plan: {
          enabled: true,
          used: 0,
          limit: 4615,
          autoPercentUsed: 0,
          apiPercentUsed: 0,
          totalPercentUsed: 0,
        },
        onDemand: options.onDemand ?? { enabled: false, used: 0, limit: null, remaining: null },
      },
    },
    planInfo: {
      planInfo: {
        planName: "Premium",
        includedUsagePeriod: "INCLUDED_USAGE_PERIOD_WEEKLY",
        includedUsageResetsAt: String(options.weekEnd),
      },
    },
    profile: { authId: "grok|user_456", email: "person@example.com" },
    currentPeriod: options.currentPeriod,
  });
}

function expectNoSecret(response: unknown, ...secrets: readonly string[]): void {
  const encoded = JSON.stringify(response);
  for (const secret of secrets) {
    expect(encoded).not.toContain(secret);
  }
}

// ---------------------------------------------------------------------------
// Upstream answers: parseCursorUsage (legacy /auth/usage)
// ---------------------------------------------------------------------------

describe("cursorConnector after the switch — legacy /auth/usage answers", () => {
  test.each([
    ["null", null, "malformedPayload"],
    ["a string", "invalid", "malformedPayload"],
    ["an array", [], "malformedPayload"],
    ["no recognized quota", { someOtherField: "hello", startOfMonth: "2026-07-01" }, "noData"],
    ["an empty object", {}, "malformedPayload"],
  ] as const)("%s gives %s", async (_name, payload, kind) => {
    const client = recorder({ [`GET ${AUTH_USAGE_URL}`]: jsonResponse(payload) });
    const error = await errorFrom(client.fetch, bearerCredential("invented-token"));
    expect(error.kind).toBe(kind);
  });

  test("emits an uncapped used-only gpt-4 bucket when maxRequestUsage is null", async () => {
    const client = recorder({
      [`GET ${AUTH_USAGE_URL}`]: jsonResponse({
        "gpt-4": { numRequests: 0, numRequestsTotal: 0, numTokens: 0, maxTokenUsage: null, maxRequestUsage: null },
        startOfMonth: "2026-07-23T01:19:45.000Z",
      }),
    });
    const response = await runCursor(client.fetch, bearerCredential("invented-token"));
    expect(response.report.windows).toEqual([
      {
        id: "cursor:requests:gpt-4",
        label: "gpt-4 requests",
        windowSeconds: 2_592_000,
        unit: "requests",
        used: 0,
        severity: "unknown",
        resetsAtMs: AUG_23_MS,
      },
    ]);
  });

  test("parses capped and uncapped request buckets with remaining amounts and wire severity", async () => {
    const client = recorder({
      [`GET ${AUTH_USAGE_URL}`]: jsonResponse({
        "gpt-4": { numRequests: 150, maxRequestUsage: 500 },
        "claude-3-5-sonnet": { used: 80, limit: 100 },
        "gpt-4-32k": { numRequests: 12, maxRequestUsage: null },
        startOfMonth: "2026-07-01T00:00:00.000Z",
      }),
    });
    const response = await runCursor(client.fetch, bearerCredential("invented-token"));
    expect(response.report.windows).toEqual([
      {
        id: "cursor:requests:gpt-4",
        label: "gpt-4 requests",
        windowSeconds: 2_592_000,
        unit: "requests",
        used: 150,
        limit: 500,
        remaining: 350,
        resolvedFraction: 150 / 500,
        severity: "ok",
        resetsAtMs: AUG_1_MS,
      },
      {
        id: "cursor:requests:claude-3-5-sonnet",
        label: "claude-3-5-sonnet requests",
        windowSeconds: 2_592_000,
        unit: "requests",
        used: 80,
        limit: 100,
        remaining: 20,
        resolvedFraction: 0.8,
        severity: "warning",
        resetsAtMs: AUG_1_MS,
      },
      {
        id: "cursor:requests:gpt-4-32k",
        label: "gpt-4-32k requests",
        windowSeconds: 2_592_000,
        unit: "requests",
        used: 12,
        severity: "unknown",
        resetsAtMs: AUG_1_MS,
      },
    ]);
  });

  test("parses USD/billing buckets with stable ids, labels and remaining amounts", async () => {
    const client = recorder({
      [`GET ${AUTH_USAGE_URL}`]: jsonResponse({
        planUsage: { used: 15.5, limit: 20.0 },
        "usd-custom": { amountUsed: 45, amountLimit: 50 },
      }),
    });
    const response = await runCursor(client.fetch, bearerCredential("invented-token"));
    expect(response.report.windows).toEqual([
      {
        id: "cursor:usd:planusage",
        label: "planUsage spend",
        windowSeconds: 2_592_000,
        unit: "usd",
        used: 15.5,
        limit: 20,
        remaining: 4.5,
        resolvedFraction: 15.5 / 20,
        severity: "ok",
      },
      {
        id: "cursor:usd:usd-custom",
        label: "usd-custom spend",
        windowSeconds: 2_592_000,
        unit: "usd",
        used: 45,
        limit: 50,
        remaining: 5,
        resolvedFraction: 45 / 50,
        severity: "warning",
      },
    ]);
  });

  test("derives resetsAtMs directly from billingCycleEnd", async () => {
    const client = recorder({
      [`GET ${AUTH_USAGE_URL}`]: jsonResponse({
        "gpt-4": { numRequests: 10, maxRequestUsage: 10 },
        billingCycleEnd: "2026-07-20T00:00:00.000Z",
      }),
    });
    const response = await runCursor(client.fetch, bearerCredential("invented-token"));
    expect(response.report.windows).toEqual([
      {
        id: "cursor:requests:gpt-4",
        label: "gpt-4 requests",
        windowSeconds: 2_592_000,
        unit: "requests",
        used: 10,
        limit: 10,
        remaining: 0,
        resolvedFraction: 1,
        severity: "exhausted",
        resetsAtMs: Date.parse("2026-07-20T00:00:00.000Z"),
      },
    ]);
  });
});

// ---------------------------------------------------------------------------
// Upstream answers: parseCursorIndividualUsage (/api/usage-summary)
// ---------------------------------------------------------------------------

describe("cursorConnector after the switch — dashboard usage-summary answers", () => {
  test("parses personal usage cents into a capped monthly dollar limit", async () => {
    const payload = {
      individualUsage: {
        overall: { enabled: true, used: "9000", limit: "10000", remaining: "1000" },
      },
      teamUsage: { onDemand: { enabled: true, used: 900000, limit: 1000000, remaining: 100000 } },
      billingCycleEnd: "2026-08-20T00:00:00.000Z",
    };
    const client = recorder(oauthRoutes({ summary: payload }));
    const response = await runCursor(client.fetch, oauthCredential(OAUTH_TOKEN));
    expect(response.report.windows).toEqual([
      {
        id: "cursor:usd:individual-overall",
        label: "Personal 사용량",
        windowSeconds: 2_592_000,
        unit: "usd",
        used: 90,
        limit: 100,
        remaining: 10,
        resolvedFraction: 0.9,
        severity: "warning",
        resetsAtMs: AUG_20_MS,
      },
    ]);
    expect(client.calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `GET ${AUTH_USAGE_URL}`,
      `GET ${USAGE_SUMMARY_URL}`,
      `POST ${GET_PLAN_INFO_URL}`,
    ]);
  });

  test("maps plan auto/api percent rails and on-demand cents", async () => {
    const payload = {
      individualUsage: {
        plan: {
          enabled: true,
          used: 1504,
          limit: 7000,
          remaining: 5496,
          autoPercentUsed: 1.85,
          apiPercentUsed: 0,
          totalPercentUsed: 1.63,
        },
        onDemand: { enabled: true, used: 0, limit: 2000, remaining: 2000 },
      },
      billingCycleEnd: "2026-09-08T08:00:31.000Z",
    };
    const client = recorder(oauthRoutes({ summary: payload }));
    const response = await runCursor(client.fetch, oauthCredential(OAUTH_TOKEN));
    expect(response.report.windows).toEqual([
      {
        id: "cursor:usd:individual-auto",
        label: "Cursor Models",
        windowSeconds: 2_592_000,
        unit: "percent",
        used: (1.85 / 100) * 100,
        resolvedFraction: 1.85 / 100,
        severity: "ok",
        resetsAtMs: SEP_8_MS,
      },
      {
        id: "cursor:usd:individual-api",
        label: "Other Models",
        windowSeconds: 2_592_000,
        unit: "percent",
        used: 0,
        resolvedFraction: 0,
        severity: "ok",
        resetsAtMs: SEP_8_MS,
      },
      {
        id: "cursor:usd:individual-ondemand",
        label: "On-Demand 사용량",
        windowSeconds: 2_592_000,
        unit: "usd",
        used: 0,
        limit: 20,
        remaining: 20,
        resolvedFraction: 0,
        severity: "ok",
        resetsAtMs: SEP_8_MS,
      },
    ]);
  });

  test("reports Other Models as a percent, never as a share of plan.limit", async () => {
    const payload = {
      membershipType: "ultra",
      individualUsage: {
        plan: { enabled: true, used: 20336, limit: 40000, autoPercentUsed: 5.164, apiPercentUsed: 48.44 },
        onDemand: { enabled: false, used: 0, limit: null, remaining: null },
      },
    };
    const client = recorder(oauthRoutes({ summary: payload }));
    const response = await runCursor(client.fetch, oauthCredential(OAUTH_TOKEN));
    expect(response.report.windows).toEqual([
      {
        id: "cursor:usd:individual-auto",
        label: "Cursor Models",
        windowSeconds: 2_592_000,
        unit: "percent",
        used: (5.164 / 100) * 100,
        resolvedFraction: 5.164 / 100,
        severity: "ok",
      },
      {
        id: "cursor:usd:individual-api",
        label: "Other Models",
        windowSeconds: 2_592_000,
        unit: "percent",
        used: (48.44 / 100) * 100,
        resolvedFraction: 48.44 / 100,
        severity: "ok",
      },
    ]);
  });

  const enabledPlan = {
    enabled: true,
    used: 1504,
    limit: 7000,
    remaining: 5496,
    autoPercentUsed: 1.85,
    apiPercentUsed: 0,
  };

  test.each([
    [
      "prefers overall over plan",
      { overall: { enabled: true, used: 100, limit: 1000, remaining: 900 }, plan: enabledPlan },
      ["cursor:usd:individual-overall"],
    ],
    [
      "falls back to plan when overall is disabled",
      { overall: { enabled: false, used: 100, limit: 1000, remaining: 900 }, plan: enabledPlan },
      ["cursor:usd:individual-auto", "cursor:usd:individual-api"],
    ],
    [
      "keeps on-demand when the plan is disabled",
      {
        plan: { ...enabledPlan, enabled: false },
        onDemand: { enabled: true, used: 0, limit: 2000, remaining: 2000 },
      },
      ["cursor:usd:individual-ondemand"],
    ],
    ["rejects a disabled plan despite stale percents", { plan: { ...enabledPlan, enabled: false } }, null],
    ["rejects a disabled overall", { overall: { enabled: false, used: 100, limit: 1000, remaining: 900 } }, null],
    ["rejects a malformed overall", { overall: { limit: null, used: "invalid" } }, null],
    ["rejects a zero limit", { overall: { used: 0, limit: 0, remaining: 0 } }, null],
    ["rejects a negative limit", { overall: { used: 0, limit: -100, remaining: 0 } }, null],
  ] as const)("%s", async (_name, individualUsage, ids) => {
    const client = recorder(oauthRoutes({ summary: { individualUsage } }));
    if (ids === null) {
      const error = await errorFrom(client.fetch, oauthCredential(OAUTH_TOKEN));
      expect(error.kind).toBe("noData");
    } else {
      const response = await runCursor(client.fetch, oauthCredential(OAUTH_TOKEN));
      expect(response.report.windows.map((window) => window.id)).toEqual([...ids]);
    }
  });

  test("emits uncapped used-only dollar usage when overall limit is null", async () => {
    const client = recorder(
      oauthRoutes({ summary: { individualUsage: { overall: { enabled: true, used: "2500", limit: null } } } }),
    );
    const response = await runCursor(client.fetch, oauthCredential(OAUTH_TOKEN));
    expect(response.report.windows).toEqual([
      {
        id: "cursor:usd:individual-overall",
        label: "Personal 사용량",
        windowSeconds: 2_592_000,
        unit: "usd",
        used: 25,
        severity: "unknown",
      },
    ]);
  });

  test.each([
    [
      { used: 0, limit: 5000, remaining: 1500 },
      { used: 35, limit: 50, remaining: 15, resolvedFraction: 0.7 },
    ],
    [
      { used: 100, limit: 1000, remaining: 0 },
      { used: 1, limit: 10, remaining: 9, resolvedFraction: 0.1 },
    ],
  ])("reconciles overall %p", async (overall, amount) => {
    const client = recorder(oauthRoutes({ summary: { individualUsage: { overall } } }));
    const response = await runCursor(client.fetch, oauthCredential(OAUTH_TOKEN));
    expect(response.report.windows).toEqual([
      {
        id: "cursor:usd:individual-overall",
        label: "Personal 사용량",
        windowSeconds: 2_592_000,
        unit: "usd",
        severity: "ok",
        ...amount,
      },
    ]);
  });
});

// ---------------------------------------------------------------------------
// Upstream answers: unified X Subscription and weekly merged plans
// ---------------------------------------------------------------------------

const NO_CREDIT = { enabled: false, used: 0, limit: 0, remaining: 0 };
const WITH_CREDIT = { enabled: true, used: 500, limit: 5000, remaining: 4500 };

type UnifiedPercent = 0 | 10 | 40 | 90 | 100;

const UNIFIED_POOL: Readonly<
  Record<
    UnifiedPercent,
    {
      readonly used: number;
      readonly limit: number;
      readonly remaining: number;
      readonly resolvedFraction: number;
      readonly severity: "ok" | "warning" | "exhausted";
    }
  >
> = {
  0: { used: 0, limit: 553.95, remaining: 553.95, resolvedFraction: 0, severity: "ok" },
  10: {
    used: 55.400000000000006,
    limit: 553.95,
    remaining: 498.55000000000007,
    resolvedFraction: 0.10000902608538677,
    severity: "ok",
  },
  40: {
    used: 221.58000000000004,
    limit: 553.95,
    remaining: 332.37,
    resolvedFraction: 0.4,
    severity: "ok",
  },
  90: {
    used: 498.56000000000006,
    limit: 553.95,
    remaining: 55.389999999999986,
    resolvedFraction: 0.9000090260853868,
    severity: "warning",
  },
  100: { used: 553.95, limit: 553.95, remaining: 0, resolvedFraction: 1, severity: "exhausted" },
};

const PREPAID_CREDIT = {
  id: "cursor:usd:individual-api",
  label: "Other Models (prepaid credit)",
  unit: "usd",
  used: 5,
  limit: 50,
  remaining: 45,
  resolvedFraction: 0.1,
  severity: "ok",
} as const;

function xSubscriptionPayload(poolPercentUsed: UnifiedPercent, onDemand: Readonly<Record<string, unknown>>) {
  return {
    billingCycleEnd: "2026-10-01T00:00:00.000Z",
    membershipType: "unified_ultra",
    individualUsage: {
      plan: {
        enabled: true,
        used: Math.round(55395 * (poolPercentUsed / 100)),
        limit: 55395,
        autoPercentUsed: 0,
        apiPercentUsed: 0,
        totalPercentUsed: poolPercentUsed,
      },
      onDemand,
    },
  };
}

function xSubscriptionRoutes(poolPercentUsed: UnifiedPercent, onDemand: Readonly<Record<string, unknown>>) {
  return oauthRoutes({
    authUsage: {},
    summary: xSubscriptionPayload(poolPercentUsed, onDemand),
    planInfo: { planInfo: { planName: "Ultra", includedUsageResetsAt: String(WEEK_END_MS) } },
    profile: { authId: "github|1245379", email: "person@example.com" },
  });
}

function unifiedPoolWindow(pct: UnifiedPercent) {
  return {
    id: "cursor:usd:individual-auto",
    label: "Cursor Models",
    windowSeconds: 604_800,
    unit: "usd" as const,
    ...UNIFIED_POOL[pct],
    resetsAtMs: WEEK_END_MS,
  };
}

describe("cursorConnector after the switch — X Subscription and weekly plans", () => {
  test.each([
    [0, NO_CREDIT, "off"],
    [40, NO_CREDIT, "off"],
    [40, { enabled: true, limit: null }, "none"],
    [10, NO_CREDIT, "off"],
    [90, WITH_CREDIT, "credit"],
    [40, WITH_CREDIT, "credit"],
    [100, WITH_CREDIT, "credit"],
  ] as const)(
    "unified pool at %i%% with on-demand %p",
    async (poolPercent, onDemand, prepaid) => {
      const client = recorder(xSubscriptionRoutes(poolPercent, onDemand));
      const response = await runCursor(client.fetch, oauthCredential(UNIFIED_TOKEN));
      const prepaidRows =
        prepaid === "credit" ? [PREPAID_CREDIT] : [];
      expect(response.report.windows).toEqual([unifiedPoolWindow(poolPercent), ...prepaidRows]);
    },
  );

  test("keeps the summary's on-demand meter beside a weekly plan's pool", async () => {
    const client = recorder(
      weeklyPlanRoutes({
        weekEnd: WEEK_END_MS,
        onDemand: { enabled: true, used: 1500, limit: 5000, remaining: 3500 },
        currentPeriod: jsonResponse({
          billingCycleEnd: String(WEEK_END_MS),
          planUsage: { autoPercentUsed: 40 },
          enabled: true,
        }),
      }),
    );
    const response = await runCursor(client.fetch, oauthCredential(WEEKLY_TOKEN));
    expect(response.report.windows).toEqual([
      {
        id: "cursor:usd:individual-auto",
        label: "Cursor Models",
        windowSeconds: 604_800,
        unit: "percent",
        used: 40,
        resolvedFraction: 0.4,
        severity: "ok",
        resetsAtMs: WEEK_END_MS,
      },
      {
        id: "cursor:usd:individual-ondemand",
        label: "On-Demand 사용량",
        windowSeconds: 2_592_000,
        unit: "usd",
        used: 15,
        limit: 50,
        remaining: 35,
        resolvedFraction: 1500 / 5000,
        severity: "ok",
        resetsAtMs: SUMMARY_END_MS,
      },
    ]);
    expect(client.calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `GET ${AUTH_USAGE_URL}`,
      `GET ${USAGE_SUMMARY_URL}`,
      `POST ${GET_PLAN_INFO_URL}`,
      `POST ${GET_CURRENT_PERIOD_USAGE_URL}`,
    ]);
    const currentPeriod = client.calls[3];
    if (currentPeriod === undefined) {
      throw new Error("expected a current-period call");
    }
    expect(currentPeriod.headers.get("Accept")).toBe("application/json");
    expect(currentPeriod.headers.get("Authorization")).toBe(`Bearer ${WEEKLY_TOKEN}`);
    expect(currentPeriod.headers.get("Connect-Protocol-Version")).toBe("1");
    expect(currentPeriod.headers.get("Content-Type")).toBe("application/json");
    expect(currentPeriod.headers.get("Cookie")).toBeNull();
    expect(currentPeriod.body).toBe("{}");
  });

  test("reads a weekly merged plan's pool from the current-period meter, not the stale summary", async () => {
    const client = recorder(
      weeklyPlanRoutes({
        weekEnd: WEEK_END_MS,
        currentPeriod: jsonResponse({
          billingCycleStart: String(WEEK_END_MS - 7 * 24 * 60 * 60 * 1000),
          billingCycleEnd: String(WEEK_END_MS),
          planUsage: { autoPercentUsed: 26.28, totalPercentUsed: 26.28 },
          enabled: true,
        }),
      }),
    );
    const response = await runCursor(client.fetch, oauthCredential(WEEKLY_TOKEN));
    expect(response.report.windows).toEqual([
      {
        id: "cursor:usd:individual-auto",
        label: "Cursor Models",
        windowSeconds: 604_800,
        unit: "percent",
        used: (26.28 / 100) * 100,
        resolvedFraction: 26.28 / 100,
        severity: "ok",
        resetsAtMs: WEEK_END_MS,
      },
    ]);
    expect(client.calls.map((call) => `${call.method} ${call.url}`)).toContain(
      `POST ${GET_CURRENT_PERIOD_USAGE_URL}`,
    );
  });

  test("falls back to the summary when the weekly plan's current-period meter is unavailable", async () => {
    const client = recorder(
      weeklyPlanRoutes({
        weekEnd: WEEK_END_MS,
        currentPeriod: textResponse("Unavailable", { status: 503 }),
      }),
    );
    const response = await runCursor(client.fetch, oauthCredential(WEEKLY_TOKEN));
    expect(response.report.windows).toEqual([
      {
        id: "cursor:usd:individual-auto",
        label: "Cursor Models",
        windowSeconds: 2_592_000,
        unit: "percent",
        used: 0,
        resolvedFraction: 0,
        severity: "ok",
        resetsAtMs: SUMMARY_END_MS,
      },
      {
        id: "cursor:usd:individual-api",
        label: "Other Models",
        windowSeconds: 2_592_000,
        unit: "percent",
        used: 0,
        resolvedFraction: 0,
        severity: "ok",
        resetsAtMs: SUMMARY_END_MS,
      },
      { id: "unread:1", unit: "unknown", severity: "unknown" },
    ]);
    expect(client.calls.map((call) => `${call.method} ${call.url}`)).toContain(
      `POST ${GET_CURRENT_PERIOD_USAGE_URL}`,
    );
  });

  test("keeps the summary's monthly rails when included usage is not weekly", async () => {
    const client = recorder(
      oauthRoutes({
        authUsage: {},
        summary: {
          membershipType: "pro",
          individualUsage: { plan: { enabled: true, autoPercentUsed: 40, apiPercentUsed: 10 } },
        },
        planInfo: { planInfo: { planName: "Pro" } },
        profile: { authId: "auth0|user_123" },
      }),
    );
    const response = await runCursor(client.fetch, oauthCredential(OAUTH_TOKEN));
    expect(response.report.windows).toEqual([
      {
        id: "cursor:usd:individual-auto",
        label: "Cursor Models",
        windowSeconds: 2_592_000,
        unit: "percent",
        used: 40,
        resolvedFraction: 0.4,
        severity: "ok",
      },
      {
        id: "cursor:usd:individual-api",
        label: "Other Models",
        windowSeconds: 2_592_000,
        unit: "percent",
        used: 10,
        resolvedFraction: 0.1,
        severity: "ok",
      },
    ]);
    expect(client.calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `GET ${AUTH_USAGE_URL}`,
      `GET ${USAGE_SUMMARY_URL}`,
      `POST ${GET_PLAN_INFO_URL}`,
    ]);
  });

  test("returns legacy usage when the personal summary request fails", async () => {
    const client = recorder(
      oauthRoutes({
        authUsage: { "gpt-4": { numRequests: 10, maxRequestUsage: 100 } },
        summaryResponder: textResponse("Unavailable", { status: 503 }),
        planInfo: {},
        profile: {},
      }),
    );
    const response = await runCursor(
      client.fetch,
      oauthCredential(cursorJwt("auth0|user_789"), { email: "fallback@example.com" }),
    );
    expect(response.report.windows).toEqual([
      {
        id: "cursor:requests:gpt-4",
        label: "gpt-4 requests",
        windowSeconds: 2_592_000,
        unit: "requests",
        used: 10,
        limit: 100,
        remaining: 90,
        resolvedFraction: 0.1,
        severity: "ok",
      },
      { id: "unread:1", unit: "unknown", severity: "unknown" },
    ]);
    expect(client.calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `GET ${AUTH_USAGE_URL}`,
      `GET ${USAGE_SUMMARY_URL}`,
      `POST ${GET_PLAN_INFO_URL}`,
    ]);
    expectNoSecret(response, "fallback@example.com", "auth0|user_789");
  });

  test("shows the limits without a warning when only the plan information fails", async () => {
    const client = recorder(
      oauthRoutes({
        authUsage: {},
        summary: {
          individualUsage: { overall: { used: 2000, limit: 10000, remaining: 8000 } },
        },
        planInfoResponder: () => {
          throw new Error("plan info unavailable");
        },
        profileResponder: () => {
          throw new Error("profile unavailable");
        },
      }),
    );
    const response = await runCursor(client.fetch, oauthCredential(OAUTH_TOKEN));
    expect(response.report.windows.map((window) => window.id)).toEqual(["cursor:usd:individual-overall"]);
    expect(client.calls).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------
// Upstream answers: ranking payloads and provider fetch answers
// ---------------------------------------------------------------------------

describe("cursorConnector after the switch — the dashboard only adds", () => {
  const planUrl = "POST https://api2.cursor.sh/aiserver.v1.DashboardService/GetPlanInfo";
  const periodUrl = "POST https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage";
  const usageUrl = "GET https://api2.cursor.sh/auth/usage", summaryUrl = "GET https://cursor.com/api/usage-summary";
  const usage = jsonResponse({ startOfMonth: "2026-08-01T00:00:00.000Z", "gpt-4": { numRequests: 120, maxRequestUsage: 500 } });
  const summary = jsonResponse({ billingCycleEnd: SUMMARY_END_ISO, individualUsage: { plan: { enabled: true, autoPercentUsed: 92 } } });
  const plan = jsonResponse({ planInfo: {} });

  test.each([401, 403])("a refused summary (%i) is no refused login when the usage question was answered", async (status) => {
    const { fetch, calls } = recorder({ [usageUrl]: jsonResponse({}), [summaryUrl]: jsonResponse({}, { status }), [planUrl]: plan });
    expect((await errorFrom(fetch, oauthCredential(OAUTH_TOKEN))).kind).toBe("noData");
    expect(calls.length).toBe(3);
  });

  test("limits do not wait for a dashboard address that never answers", async () => {
    const weekly = jsonResponse({ planInfo: { includedUsagePeriod: "INCLUDED_USAGE_PERIOD_WEEKLY" } });
    const stalled = (url: string, routes: Routes): Fetcher => {
      const { fetch } = recorder(routes);
      return (target, init) => url === `POST ${target}`
        ? new Promise((_resolve, reject) => { init.signal?.addEventListener("abort", () => reject(init.signal?.reason)); })
        : fetch(target, init);
    };
    const deadline = { requestedAtMs: NOW_MS, deadlineAtMs: NOW_MS + 600 };
    const ids = async (fetch: Fetcher) => (await runCursor(fetch, oauthCredential(OAUTH_TOKEN), deadline)).report.windows.map(({ id }) => id);
    const good = ["cursor:requests:gpt-4", "cursor:usd:individual-auto"];
    expect(await ids(stalled(planUrl, { [usageUrl]: usage, [summaryUrl]: summary }))).toEqual(good);
    expect(await ids(stalled(periodUrl, { [usageUrl]: usage, [summaryUrl]: summary, [planUrl]: weekly }))).toEqual([...good, "unread:1"]);
  });
});

describe("cursorConnector after the switch — ranking payloads and provider answers", () => {
  test("maps split plan rails to percent rows (11% auto, 100% Other Models)", async () => {
    const client = recorder(
      oauthRoutes({
        summary: {
          individualUsage: { plan: { enabled: true, limit: 2000, autoPercentUsed: 11, apiPercentUsed: 100 } },
        },
      }),
    );
    const response = await runCursor(client.fetch, oauthCredential(OAUTH_TOKEN));
    expect(response.report.windows).toEqual([
      {
        id: "cursor:usd:individual-auto",
        label: "Cursor Models",
        windowSeconds: 2_592_000,
        unit: "percent",
        used: 11,
        resolvedFraction: 0.11,
        severity: "ok",
      },
      {
        id: "cursor:usd:individual-api",
        label: "Other Models",
        windowSeconds: 2_592_000,
        unit: "percent",
        used: 100,
        resolvedFraction: 1,
        severity: "exhausted",
      },
    ]);
  });

  test("maps a combined totalPercentUsed rail to USD when plan.limit is positive", async () => {
    const client = recorder(
      oauthRoutes({
        summary: {
          individualUsage: { plan: { enabled: true, limit: 2000, totalPercentUsed: 100 } },
        },
      }),
    );
    const response = await runCursor(client.fetch, oauthCredential(OAUTH_TOKEN));
    expect(response.report.windows).toEqual([
      {
        id: "cursor:usd:individual-plan",
        label: "Personal 사용량",
        windowSeconds: 2_592_000,
        unit: "usd",
        used: 20,
        limit: 20,
        remaining: 0,
        resolvedFraction: 1,
        severity: "exhausted",
      },
    ]);
  });

  test("keeps legacy plan split rails monthly and applies wire severity at 95%", async () => {
    const payload = (autoPercentUsed: number, apiPercentUsed: number) => ({
      billingCycleEnd: BILLING_END_ISO,
      membershipType: "pro_plus",
      individualUsage: { plan: { enabled: true, limit: 2000, autoPercentUsed, apiPercentUsed } },
    });

    const first = recorder(oauthRoutes({ summary: payload(5, 100) }));
    const firstResponse = await runCursor(first.fetch, oauthCredential(OAUTH_TOKEN));
    expect(firstResponse.report.windows).toEqual([
      {
        id: "cursor:usd:individual-auto",
        label: "Cursor Models",
        windowSeconds: 2_592_000,
        unit: "percent",
        used: 5,
        resolvedFraction: 0.05,
        severity: "ok",
        resetsAtMs: BILLING_END_MS,
      },
      {
        id: "cursor:usd:individual-api",
        label: "Other Models",
        windowSeconds: 2_592_000,
        unit: "percent",
        used: 100,
        resolvedFraction: 1,
        severity: "exhausted",
        resetsAtMs: BILLING_END_MS,
      },
    ]);

    const second = recorder(oauthRoutes({ summary: payload(95, 50) }));
    const secondResponse = await runCursor(second.fetch, oauthCredential(OAUTH_TOKEN));
    expect(secondResponse.report.windows).toEqual([
      {
        id: "cursor:usd:individual-auto",
        label: "Cursor Models",
        windowSeconds: 2_592_000,
        unit: "percent",
        used: 95,
        resolvedFraction: 0.95,
        severity: "critical",
        resetsAtMs: BILLING_END_MS,
      },
      {
        id: "cursor:usd:individual-api",
        label: "Other Models",
        windowSeconds: 2_592_000,
        unit: "percent",
        used: 50,
        resolvedFraction: 0.5,
        severity: "ok",
        resetsAtMs: BILLING_END_MS,
      },
    ]);
  });

  test("fetches legacy usage with only /auth/usage and the bearer header", async () => {
    for (const credential of [
      oauthCredential("test-token", { email: "user@example.com", accountId: "acc_123" }),
      bearerCredential("test-token"),
    ]) {
      const client = recorder({
        [`GET ${AUTH_USAGE_URL}`]: jsonResponse({ "gpt-4": { numRequests: 10, maxRequestUsage: 100 } }),
      });
      const response = await runCursor(client.fetch, credential);
      expect(response.report.windows).toEqual([
        {
          id: "cursor:requests:gpt-4",
          label: "gpt-4 requests",
          windowSeconds: 2_592_000,
          unit: "requests",
          used: 10,
          limit: 100,
          remaining: 90,
          resolvedFraction: 0.1,
          severity: "ok",
        },
      ]);
      expect(client.calls).toHaveLength(1);
      const call = client.calls[0];
      if (call === undefined) {
        throw new Error("expected an auth-usage call");
      }
      expect(call.method).toBe("GET");
      expect(call.url).toBe(AUTH_USAGE_URL);
      expect(call.headers.get("Accept")).toBe("application/json");
      expect(call.headers.get("Authorization")).toBe("Bearer test-token");
      expect(call.headers.get("Cookie")).toBeNull();
      expectNoSecret(response, "test-token", "user@example.com", "acc_123");
    }
  });

  test("fetches personal usage with the WorkOS cookie and plan info requests", async () => {
    const accessToken = OAUTH_TOKEN;
    const authUsagePayload = {
      "gpt-4": { numRequests: 0, maxRequestUsage: null },
      "claude-3-5-sonnet": { numRequests: 80, maxRequestUsage: 500 },
      "gpt-4-32k": { numRequests: 12, maxRequestUsage: null },
    };
    const usageSummaryPayload = {
      individualUsage: { overall: { enabled: true, used: 2000, limit: 10000, remaining: 8000 } },
      teamUsage: { onDemand: { enabled: true, used: 900000, limit: 1000000, remaining: 100000 } },
    };
    const profile = { email: "person@example.com", authId: "auth0|user_123" };
    const client = recorder(
      oauthRoutes({
        authUsage: authUsagePayload,
        summary: usageSummaryPayload,
        planInfo: profile,
        profile,
      }),
    );
    const response = await runCursor(
      client.fetch,
      oauthCredential(accessToken, {
        email: "stored@example.com",
        accountId: "account_123",
        projectId: "project_123",
      }),
    );

    expect(client.calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `GET ${AUTH_USAGE_URL}`,
      `GET ${USAGE_SUMMARY_URL}`,
      `POST ${GET_PLAN_INFO_URL}`,
    ]);
    const authUsageCall = client.calls[0];
    const summaryCall = client.calls[1];
    const planInfoCall = client.calls[2];
    if (authUsageCall === undefined || summaryCall === undefined || planInfoCall === undefined) {
      throw new Error("expected all three Cursor requests");
    }
    expect(authUsageCall.headers.get("Authorization")).toBe(`Bearer ${accessToken}`);
    expect(authUsageCall.headers.get("Accept")).toBe("application/json");
    expect(authUsageCall.headers.get("Cookie")).toBeNull();
    expect(summaryCall.headers.get("Accept")).toBe("application/json");
    expect(summaryCall.headers.get("Cookie")).toBe(
      `WorkosCursorSessionToken=${encodeURIComponent(`user_123::${accessToken}`)}`,
    );
    expect(summaryCall.headers.get("Authorization")).toBeNull();
    expect(planInfoCall.headers.get("Accept")).toBe("application/json");
    expect(planInfoCall.headers.get("Authorization")).toBe(`Bearer ${accessToken}`);
    expect(planInfoCall.headers.get("Connect-Protocol-Version")).toBe("1");
    expect(planInfoCall.headers.get("Content-Type")).toBe("application/json");
    expect(planInfoCall.headers.get("Cookie")).toBeNull();
    expect(planInfoCall.body).toBe("{}");

    expect(response.report.windows).toEqual([
      {
        id: "cursor:requests:claude-3-5-sonnet",
        label: "claude-3-5-sonnet requests",
        windowSeconds: 2_592_000,
        unit: "requests",
        used: 80,
        limit: 500,
        remaining: 420,
        resolvedFraction: 80 / 500,
        severity: "ok",
      },
      {
        id: "cursor:requests:gpt-4-32k",
        label: "gpt-4-32k requests",
        windowSeconds: 2_592_000,
        unit: "requests",
        used: 12,
        severity: "unknown",
      },
      {
        id: "cursor:usd:individual-overall",
        label: "Personal 사용량",
        windowSeconds: 2_592_000,
        unit: "usd",
        used: 20,
        limit: 100,
        remaining: 80,
        resolvedFraction: 0.2,
        severity: "ok",
      },
    ]);
    expectNoSecret(
      response,
      accessToken,
      "person@example.com",
      "stored@example.com",
      "account_123",
      "project_123",
    );
  });

  test("keeps the 1.3.0 envelope, provider and account ids, and connector version", async () => {
    const client = recorder({
      [`GET ${AUTH_USAGE_URL}`]: jsonResponse({ "gpt-4": { numRequests: 1, maxRequestUsage: 2 } }),
    });
    const request = cursorRequest(bearerCredential("invented-token"), {
      requestId: "00000000-0000-4000-8000-000000000011",
      accountRef: "00000000-0000-4000-8000-000000000022",
    });
    const response = await cursorConnector.fetchUsage({ request, fetcher: client.fetch, nowMs: NOW_MS });
    expect(response).toMatchObject({
      schemaVersion: "1.3.0",
      requestId: request.requestId,
      providerId: "cursor",
      connectorId: "cursor",
      accountRef: request.accountRef,
      status: "ok",
      completedAtMs: NOW_MS,
      report: {
        productKind: "quota",
        sourceKind: "privateApi",
        fetchedAtMs: NOW_MS,
        connectorVersion: "cursor-1",
      },
    });
  });
});

// ---------------------------------------------------------------------------
// Typed errors, deadline, answer validity and redaction that must survive
// ---------------------------------------------------------------------------

describe("cursorConnector after the switch — typed failures that must survive", () => {
  test.each([
    [401, "authRequired", {}, undefined],
    [403, "permissionDenied", {}, undefined],
    [429, "rateLimited", { "retry-after": "2" }, 2000],
    [500, "upstreamError", {}, undefined],
  ] as const)("maps HTTP %i to %s", async (status, kind, headers, retryAfterMs) => {
    const token = "invented-bearer-token";
    const fetch: Fetcher = async () => new Response("{}", { status, headers });
    const error = await errorFrom(fetch, bearerCredential(token));
    expect(error.kind).toBe(kind);
    if (retryAfterMs !== undefined) {
      expect(error.retryAfterMs).toBe(retryAfterMs);
    }
    expect(error.message).not.toContain(token);
  });

  test("maps a non-JSON primary answer to malformedPayload", async () => {
    const token = "invented-bearer-token";
    const fetch: Fetcher = async () =>
      new Response("not-json{", { status: 200, headers: { "content-type": "application/json" } });
    const error = await errorFrom(fetch, bearerCredential(token));
    expect(error.kind).toBe("malformedPayload");
    expect(error.message).not.toContain(token);
  });

  test("maps a transport failure to transport and redacts the token", async () => {
    const token = "invented-bearer-token";
    const fetch: Fetcher = async () => {
      throw new Error(`offline while sending ${token}`);
    };
    const error = await errorFrom(fetch, bearerCredential(token));
    expect(error.kind).toBe("transport");
    expect(error.message).not.toContain(token);
    expect(error.message).toBe("network failure contacting Cursor quota");
  });

  test("enforces the request deadline as a timeout", async () => {
    const token = "invented-bearer-token";
    const fetch: Fetcher = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init.signal;
        if (signal === undefined || signal === null) {
          reject(new Error("missing deadline signal"));
          return;
        }
        if (signal.aborted) {
          reject(signal.reason ?? new DOMException("deadline", "TimeoutError"));
          return;
        }
        signal.addEventListener(
          "abort",
          () => reject(signal.reason ?? new DOMException("deadline", "TimeoutError")),
          { once: true },
        );
      });
    const error = await errorFrom(fetch, bearerCredential(token), {
      requestedAtMs: NOW_MS - 1000,
      deadlineAtMs: NOW_MS + 20,
    });
    expect(error.kind).toBe("timeout");
    expect(error.message).not.toContain(token);
  });
});
