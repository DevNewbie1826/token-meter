import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { anthropicConnector } from "../src/providers/anthropic";
import { BridgeError } from "../src/protocol";
import type { BridgeRequest, OAuthCredential, Severity } from "../src/protocol";
import { buildUsageRequest } from "./helpers";

// Post-switch contract for the unchanged upstream Claude quota reader
// (packages/ai/src/usage/claude.ts at the pinned release) mapped to the
// TokenMeter/1.3.0 wire by the shared adapter. The provider's public entry is
// anthropicConnector.fetchUsage; no upstream module is imported here.

const NOW_MS = 1787011200500;
const ACCESS = "anthropic-upstream-access-unit";
const REFRESH = "anthropic-upstream-refresh-unit";

const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const CEDAR_URL = `${USAGE_URL}?cedar_ember=1&skip_spend=1`;
const JUNIPER_URL = `${USAGE_URL}?at_wall=1&skip_spend=1`;
const PROFILE_URL = "https://api.anthropic.com/api/oauth/profile";
const FAST_MODE_URL = "https://api.anthropic.com/api/claude_code_penguin_mode";

const CLAUDE_BETA = "oauth-2025-04-20";
const CLAUDE_USER_AGENT = "claude-cli/2.1.336 (external, cli)";

const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
const inHours = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();

const USAGE_PAYLOAD = {
  five_hour: { utilization: 17, resets_at: inDays(1 / 24) },
  seven_day: { utilization: 75, resets_at: inDays(3) },
  limits: [{ kind: "weekly_scoped", percent: 100, resets_at: inDays(3), scope: { model: { display_name: "Fable" } } }],
};

type RecordedCall = {
  readonly method: string;
  readonly url: string;
  readonly headers: Headers;
  readonly body: string | undefined;
  readonly init: RequestInit;
};

function recordingFetch(handler: (call: RecordedCall) => Response | Promise<Response>): {
  fetcher: (url: string, init: RequestInit) => Promise<Response>;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const fetcher = async (url: string, init: RequestInit): Promise<Response> => {
    const call: RecordedCall = {
      method: init.method ?? "GET",
      url,
      headers: new Headers(init.headers),
      body: typeof init.body === "string" ? init.body : undefined,
      init,
    };
    calls.push(call);
    return await handler(call);
  };
  return { fetcher, calls };
}

function json(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return Response.json(body, { status, ...(headers !== undefined ? { headers } : {}) });
}

/** Default answers for the upstream reader's side requests (reset probes, profile, fast mode). */
function withSideAnswers(usage: (call: RecordedCall) => Response | Promise<Response>) {
  return async (call: RecordedCall): Promise<Response> => {
    if (call.url === USAGE_URL) return await usage(call);
    if (call.url === CEDAR_URL || call.url === JUNIPER_URL) return json({ five_hour: null });
    if (call.url === PROFILE_URL) return json({}, 404);
    if (call.url === FAST_MODE_URL) return json({}, 404);
    throw new Error(`unexpected Anthropic URL: ${call.url}`);
  };
}

function oauthCredential(): OAuthCredential {
  return {
    kind: "oauth",
    secret: ACCESS,
    oauth: {
      access: ACCESS,
      refresh: REFRESH,
      expiresAtMs: NOW_MS + 3_600_000,
      identity: { accountId: "acct_upstream_unit", email: "unit@example.invalid", orgId: "org_upstream_unit" },
    },
  };
}

function usageRequest(overrides: { readonly deadlineAtMs?: number } = {}): BridgeRequest {
  return buildUsageRequest({
    providerId: "anthropic",
    connectorId: "anthropic",
    requestedAtMs: 1787011200000,
    deadlineAtMs: overrides.deadlineAtMs ?? 1787011210000,
    credential: oauthCredential(),
  });
}

async function fetchUsage(
  handler: (call: RecordedCall) => Response | Promise<Response>,
  request: BridgeRequest = usageRequest(),
): Promise<{ response: Awaited<ReturnType<typeof anthropicConnector.fetchUsage>>; calls: RecordedCall[] }> {
  const { fetcher, calls } = recordingFetch(withSideAnswers(handler));
  const response = await anthropicConnector.fetchUsage({ request, fetcher, nowMs: NOW_MS });
  return { response, calls };
}

async function errorFrom(
  handler: (call: RecordedCall) => Response | Promise<Response>,
  request: BridgeRequest = usageRequest(),
): Promise<{ error: BridgeError; calls: RecordedCall[] }> {
  const { fetcher, calls } = recordingFetch(withSideAnswers(handler));
  try {
    await anthropicConnector.fetchUsage({ request, fetcher, nowMs: NOW_MS });
  } catch (error) {
    if (error instanceof BridgeError) return { error, calls };
    throw error;
  }
  throw new Error("expected BridgeError but fetchUsage succeeded");
}

type PercentRow = {
  readonly id: string;
  readonly label?: string;
  readonly unit: "percent";
  readonly resolvedFraction: number;
  readonly severity: Severity;
  readonly used: number;
  readonly limit: number;
  readonly remaining: number;
  readonly remainingFraction: number;
  readonly resetsAtMs?: number;
  readonly windowSeconds: number;
};

/** Expected post-switch wire row for an upstream percentUsageAmount. */
function percentRow(args: {
  readonly id: string;
  readonly label?: string;
  readonly used: number;
  readonly severity: Severity;
  readonly resetsAt?: string;
  readonly windowSeconds: number;
}): PercentRow {
  const used = Math.min(Math.max(args.used, 0), 100);
  const fraction = used / 100;
  return {
    id: args.id,
    ...(args.label !== undefined ? { label: args.label } : {}),
    unit: "percent",
    resolvedFraction: fraction,
    severity: args.severity,
    used,
    limit: 100,
    remaining: Math.max(0, 100 - used),
    remainingFraction: Math.max(0, 1 - fraction),
    ...(args.resetsAt !== undefined ? { resetsAtMs: Date.parse(args.resetsAt) } : {}),
    windowSeconds: args.windowSeconds,
  };
}

type ExtraRow = {
  readonly id: "anthropic:extra";
  readonly label: "Claude Extra Usage";
  readonly unit: "usd";
  readonly resolvedFraction?: number;
  readonly severity: Severity;
  readonly used: number;
  readonly limit?: number;
  readonly remaining?: number;
  readonly remainingFraction?: number;
};

function extraRow(args: { readonly used: number; readonly limit?: number; readonly severity: Severity }): ExtraRow {
  if (args.limit === undefined) {
    return { id: "anthropic:extra", label: "Claude Extra Usage", unit: "usd", severity: args.severity, used: args.used };
  }
  const fraction = args.used / args.limit;
  const remaining = Math.max(0, args.limit - args.used);
  return {
    id: "anthropic:extra",
    label: "Claude Extra Usage",
    unit: "usd",
    resolvedFraction: fraction,
    severity: args.severity,
    used: args.used,
    limit: args.limit,
    remaining,
    remainingFraction: remaining / args.limit,
  };
}

const FIVE_HOUR_42 = percentRow({ id: "anthropic:5h", used: 42, severity: "ok", windowSeconds: 18_000 });

function money(amount_minor: number, currency = "USD", exponent: number | null = 2) {
  return exponent === null ? { amount_minor, currency } : { amount_minor, currency, exponent };
}
const spendOf = (used: unknown, limit: unknown = null) => ({ enabled: true, used, limit });
const legacy = (overrides: Record<string, unknown> = {}) => ({
  is_enabled: true,
  monthly_limit: 10_000,
  used_credits: 1_234,
  ...overrides,
});
const UNSAFE = Number.MAX_SAFE_INTEGER + 1;

describe("anthropic upstream reader parity — requests and wire envelope", () => {
  let savedVersion: string | undefined;
  beforeAll(() => {
    savedVersion = process.env["PI_AI_CLAUDE_CODE_VERSION"];
    delete process.env["PI_AI_CLAUDE_CODE_VERSION"];
  });
  afterAll(() => {
    if (savedVersion === undefined) delete process.env["PI_AI_CLAUDE_CODE_VERSION"];
    else process.env["PI_AI_CLAUDE_CODE_VERSION"] = savedVersion;
  });

  test("uses Claude 2.1.336 headers and canonical-host requests for usage, probes, profile and fast mode", async () => {
    const { response, calls } = await fetchUsage(() =>
      json(USAGE_PAYLOAD, 200, { "anthropic-organization-id": "org_from_header" }),
    );

    expect(calls.map((call) => call.url)).toEqual([
      USAGE_URL,
      CEDAR_URL,
      JUNIPER_URL,
      PROFILE_URL,
      FAST_MODE_URL,
    ]);
    for (const call of calls) {
      expect(new URL(call.url).hostname).toBe("api.anthropic.com");
      expect(call.method).toBe("GET");
      expect(call.body).toBeUndefined();
      expect(call.headers.get("authorization")).toBe(`Bearer ${ACCESS}`);
      expect(call.headers.get("user-agent")).toBe(CLAUDE_USER_AGENT);
      expect(call.headers.get("anthropic-beta")).toBe(CLAUDE_BETA);
      expect(call.headers.get("accept")).toBe("application/json, text/plain, */*");
      expect(call.headers.get("accept-encoding")).toBe("gzip, compress, deflate, br");
      expect(call.headers.get("content-type")).toBe("application/json");
      expect(call.headers.get("connection")).toBe("keep-alive");
    }

    const request = usageRequest();
    expect(response.schemaVersion).toBe("1.3.0");
    expect(response.status).toBe("ok");
    expect(response.requestId).toBe(request.requestId);
    expect(response.providerId).toBe("anthropic");
    expect(response.connectorId).toBe("anthropic");
    expect(response.accountRef).toBe(request.accountRef);
    expect(response.completedAtMs).toBe(NOW_MS);
    expect(response.report.productKind).toBe("quota");
    expect(response.report.sourceKind).toBe("privateApi");
    expect(response.report.fetchedAtMs).toBe(NOW_MS);
    expect(response.report.connectorVersion).toBe("anthropic-1");
    expect(response.report.windows).toEqual([
      percentRow({ id: "anthropic:5h", used: 17, severity: "ok", resetsAt: USAGE_PAYLOAD.five_hour.resets_at, windowSeconds: 18_000 }),
      percentRow({ id: "anthropic:7d", used: 75, severity: "ok", resetsAt: USAGE_PAYLOAD.seven_day.resets_at, windowSeconds: 604_800 }),
      percentRow({ id: "anthropic:7d:fable", label: "Fable", used: 100, severity: "exhausted", resetsAt: USAGE_PAYLOAD.limits[0]!.resets_at, windowSeconds: 604_800 }),
    ]);
    const serialized = JSON.stringify(response);
    expect(serialized).not.toContain(ACCESS);
    expect(serialized).not.toContain(REFRESH);
    expect(serialized).not.toContain("org_from_header");
  });

  test("keeps profile plan and fast-mode answers outside the closed 1.3.0 report", async () => {
    const { response, calls } = await fetchUsage((call) => {
      if (call.url === PROFILE_URL) {
        return json({ organization: { organization_type: "claude_max", rate_limit_tier: "default_claude_max_20x" } });
      }
      if (call.url === FAST_MODE_URL) return json({ enabled: true });
      return json(USAGE_PAYLOAD);
    });

    expect(calls.map((call) => call.url)).toEqual([
      USAGE_URL,
      CEDAR_URL,
      JUNIPER_URL,
      PROFILE_URL,
      FAST_MODE_URL,
    ]);
    expect(response.status).toBe("ok");
    expect(response.report.windows).toHaveLength(3);
    const serialized = JSON.stringify(response);
    for (const forbidden of ["Max 20x", "subscriptionPlan", "fastMode", "spendOnly", "orgId", "accountId", "resetCredits", "raw"]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  test("swallows failed reset, profile and fast-mode probes without losing the report", async () => {
    const { response, calls } = await fetchUsage((call) => {
      if (call.url === PROFILE_URL) return json({ error: "boom" }, 500);
      if (call.url === FAST_MODE_URL) return json({ error: "busy" }, 503);
      return json(USAGE_PAYLOAD);
    });

    // The cedar probe failed, so the upstream reader stops reset discovery there;
    // profile and fast mode run in parallel and fail without failing the report.
    expect(calls.map((call) => call.url)).toEqual([USAGE_URL, CEDAR_URL, PROFILE_URL, FAST_MODE_URL]);
    expect(response.status).toBe("ok");
    expect(response.report.windows.map((window) => window.id)).toEqual([
      "anthropic:5h",
      "anthropic:7d",
      "anthropic:7d:fable",
    ]);
  });

  test("reports exhausted extra usage for a spend-only seat and never exposes the profile plan", async () => {
    const spent = {
      five_hour: null,
      seven_day: null,
      limits: [],
      extra_usage: { is_enabled: true, monthly_limit: 15_000, used_credits: 15_009 },
    };
    const { response } = await fetchUsage((call) => {
      if (call.url === PROFILE_URL) {
        return json({ organization: { organization_type: "claude_enterprise", rate_limit_tier: "default_claude_zero" } });
      }
      return json(spent);
    });
    expect(response.report.windows).toEqual([
      extraRow({ used: 150.09, limit: 150, severity: "exhausted" }),
    ]);
  });
});

describe("anthropic upstream reader parity — usage endpoint and headers answers", () => {
  test("surfaces the Fable weekly scoped row and shared session/weekly fallbacks from limits[]", async () => {
    const [fiveHourReset, sevenDayReset, fableReset] = [inHours(5), inHours(72), inHours(96)];
    const limitRow = (kind: string, percent: number, resets_at: string, scope: unknown = null, is_active = true) => ({
      kind,
      group: kind === "session" ? "session" : "weekly",
      percent,
      severity: "normal",
      resets_at,
      scope,
      is_active,
    });
    const fableScope = { model: { display_name: "Fable", id: null }, surface: null };
    const payload = {
      five_hour: { utilization: 16, resets_at: fiveHourReset },
      seven_day: { utilization: 18, resets_at: sevenDayReset },
      seven_day_opus: null,
      seven_day_sonnet: null,
      limits: [
        limitRow("session", 16, fiveHourReset),
        limitRow("weekly_all", 18, sevenDayReset),
        limitRow("weekly_scoped", 28, fableReset, fableScope),
      ],
    };
    const { response } = await fetchUsage(() => json(payload));
    expect(response.report.windows.map((window) => window.id)).toEqual([
      "anthropic:5h",
      "anthropic:7d",
      "anthropic:7d:fable",
    ]);
    expect(response.report.windows).toEqual([
      percentRow({ id: "anthropic:5h", used: 16, severity: "ok", resetsAt: fiveHourReset, windowSeconds: 18_000 }),
      percentRow({ id: "anthropic:7d", used: 18, severity: "ok", resetsAt: sevenDayReset, windowSeconds: 604_800 }),
      percentRow({ id: "anthropic:7d:fable", label: "Fable", used: 28, severity: "ok", resetsAt: fableReset, windowSeconds: 604_800 }),
    ]);
  });

  test("does not invent reset timestamps when Claude omits them", async () => {
    const { response } = await fetchUsage(() => json({ five_hour: { utilization: 42 } }));
    expect(response.report.windows).toEqual([
      percentRow({ id: "anthropic:5h", used: 42, severity: "ok", windowSeconds: 18_000 }),
    ]);
  });

  test("surfaces an inactive scoped weekly row and skips an unnamed one", async () => {
    const reset = inHours(96);
    const fiveHourReset = inHours(5);
    const limitRow = (kind: string, percent: number, resets_at: string, scope: unknown, is_active = true) => ({
      kind,
      group: "weekly",
      percent,
      severity: "normal",
      resets_at,
      scope,
      is_active,
    });
    const payload = {
      five_hour: { utilization: 16, resets_at: fiveHourReset },
      limits: [
        limitRow("weekly_scoped", 5, reset, { model: { display_name: "Fable", id: null }, surface: null }, false),
        limitRow("weekly_scoped", 40, reset, { model: null, surface: null }),
      ],
    };
    const { response } = await fetchUsage(() => json(payload));
    expect(response.report.windows.map((window) => window.id)).toEqual(["anthropic:5h", "anthropic:7d:fable"]);
    expect(response.report.windows).toEqual([
      percentRow({ id: "anthropic:5h", used: 16, severity: "ok", resetsAt: fiveHourReset, windowSeconds: 18_000 }),
      percentRow({ id: "anthropic:7d:fable", label: "Fable", used: 5, severity: "ok", resetsAt: reset, windowSeconds: 604_800 }),
    ]);
  });

  test("accepts a limits-only session/weekly_all payload", async () => {
    const [fiveHourReset, sevenDayReset] = [inHours(5), inHours(72)];
    const payload = {
      limits: [
        { kind: "session", group: "session", percent: 16, severity: "normal", resets_at: fiveHourReset, scope: null, is_active: true },
        { kind: "weekly_all", group: "weekly", percent: 18, severity: "normal", resets_at: sevenDayReset, scope: null, is_active: true },
      ],
    };
    const { response } = await fetchUsage(() => json(payload));
    expect(response.report.windows).toEqual([
      percentRow({ id: "anthropic:5h", used: 16, severity: "ok", resetsAt: fiveHourReset, windowSeconds: 18_000 }),
      percentRow({ id: "anthropic:7d", used: 18, severity: "ok", resetsAt: sevenDayReset, windowSeconds: 604_800 }),
    ]);
  });

  test("keeps legacy opus and sonnet rows alongside a scoped Opus row without dropping duplicates", async () => {
    const reset = inHours(24);
    const payload = {
      five_hour: { utilization: 10, resets_at: reset },
      seven_day: { utilization: 20, resets_at: reset },
      seven_day_opus: { utilization: 40, resets_at: reset },
      seven_day_sonnet: { utilization: 30, resets_at: reset },
      limits: [
        {
          kind: "weekly_scoped",
          percent: 60,
          resets_at: reset,
          scope: { model: { display_name: "Opus" } },
          is_active: true,
        },
      ],
    };
    const { response } = await fetchUsage(() => json(payload));
    expect(response.report.windows.map((window) => window.id)).toEqual([
      "anthropic:5h",
      "anthropic:7d",
      "anthropic:7d:opus",
      "anthropic:7d:sonnet",
      "anthropic:7d:opus",
    ]);
    expect(response.report.windows).toEqual([
      percentRow({ id: "anthropic:5h", used: 10, severity: "ok", resetsAt: reset, windowSeconds: 18_000 }),
      percentRow({ id: "anthropic:7d", used: 20, severity: "ok", resetsAt: reset, windowSeconds: 604_800 }),
      percentRow({ id: "anthropic:7d:opus", label: "Opus", used: 40, severity: "ok", resetsAt: reset, windowSeconds: 604_800 }),
      percentRow({ id: "anthropic:7d:sonnet", label: "Sonnet", used: 30, severity: "ok", resetsAt: reset, windowSeconds: 604_800 }),
      percentRow({ id: "anthropic:7d:opus", label: "Opus", used: 60, severity: "ok", resetsAt: reset, windowSeconds: 604_800 }),
    ]);
  });

  test("drops limits without usable utilization instead of showing them as 0", async () => {
    const reset = inHours(24);
    const payload = {
      five_hour: { utilization: 30, resets_at: reset },
      limits: [
        { kind: "weekly_scoped", resets_at: reset, scope: { model: { display_name: "Fable" } } },
        { kind: "weekly_scoped", percent: "not-a-number", resets_at: reset, scope: { model: { display_name: "Mythos" } } },
      ],
    };
    const { response } = await fetchUsage(() => json(payload));
    expect(response.report.windows).toEqual([
      percentRow({ id: "anthropic:5h", used: 30, severity: "ok", resetsAt: reset, windowSeconds: 18_000 }),
    ]);
  });

  test("derives wire severity bands instead of copying the upstream 0.9 warning threshold", async () => {
    const reset = inHours(24);
    const payload = {
      five_hour: { utilization: 85, resets_at: reset },
      seven_day: { utilization: 96, resets_at: reset },
    };
    const { response } = await fetchUsage(() => json(payload));
    expect(response.report.windows).toEqual([
      percentRow({ id: "anthropic:5h", used: 85, severity: "warning", resetsAt: reset, windowSeconds: 18_000 }),
      percentRow({ id: "anthropic:7d", used: 96, severity: "critical", resetsAt: reset, windowSeconds: 604_800 }),
    ]);
  });
});

describe("anthropic upstream reader parity — extra usage answers", () => {
  test.each([
    [
      "spend-only uncapped",
      { spend: { ...spendOf(money(1_234)), percent: 0 } },
      [FIVE_HOUR_42, extraRow({ used: 12.34, severity: "unknown" })],
    ],
    [
      "legacy-only uncapped",
      { extra_usage: legacy({ monthly_limit: null }) },
      [FIVE_HOUR_42, extraRow({ used: 12.34, severity: "unknown" })],
    ],
  ])("accepts %s payload", async (_name, extra, expected) => {
    const { response } = await fetchUsage(() => json({ five_hour: { utilization: 42 }, ...extra }));
    expect(response.report.windows).toEqual(expected);
  });

  test.each([
    [
      "zero capped spend",
      { spend: spendOf(money(0), money(50_000)) },
      extraRow({ used: 0, limit: 500, severity: "ok" }),
    ],
    [
      "45000 minor units of 50000",
      { spend: { ...spendOf(money(45_000), money(50_000)), percent: 0 } },
      extraRow({ used: 450, limit: 500, severity: "warning" }),
    ],
    [
      "50000 minor units of 50000",
      { spend: { ...spendOf(money(50_000), money(50_000)), percent: 0 } },
      extraRow({ used: 500, limit: 500, severity: "exhausted" }),
    ],
    [
      "62500 minor units of 50000",
      { spend: { ...spendOf(money(62_500), money(50_000)), percent: 0 } },
      extraRow({ used: 625, limit: 500, severity: "exhausted" }),
    ],
    [
      "exponent 3 with lowercase usd",
      { spend: spendOf(money(12_345, "usd", 3)) },
      extraRow({ used: 12.345, severity: "unknown" }),
    ],
    [
      "valid spend over legacy extra_usage",
      { spend: spendOf(money(500), money(1_000)), extra_usage: legacy() },
      extraRow({ used: 5, limit: 10, severity: "ok" }),
    ],
    [
      "spent fast-mode credit cap",
      { extra_usage: { is_enabled: true, monthly_limit: 5_000, used_credits: 5_000 } },
      extraRow({ used: 50, limit: 50, severity: "exhausted" }),
    ],
  ])("normalizes capped %s without inventing a reset window", async (_name, extra, expected) => {
    const { response } = await fetchUsage(() => json({ five_hour: { utilization: 42 }, ...extra }));
    expect(response.report.windows).toEqual([FIVE_HOUR_42, expected]);
  });

  test.each([
    ["disabled", { enabled: false, used: money(500), limit: null }],
    ["non-object", "unavailable"],
    ["non-true gate", { enabled: "yes", used: money(500), limit: null }],
    ["invalid used", spendOf({ amount_minor: "invalid", currency: "USD", exponent: 2 })],
    ["fractional used", spendOf(money(1.5))],
    ["negative used", spendOf(money(-1))],
    ["fractional exponent", spendOf(money(500, "USD", 1.5))],
    ["negative exponent", spendOf(money(500, "USD", -1))],
    ["non-USD used", spendOf(money(500, "EUR"))],
    ["missing used exponent", spendOf(money(500, "USD", null))],
    ["missing used currency", spendOf({ amount_minor: 500, exponent: 2 })],
    ["missing limit key", { enabled: true, used: money(500) }],
    ["invalid limit", spendOf(money(500), { amount_minor: "invalid", currency: "USD", exponent: 2 })],
    ["zero limit", spendOf(money(500), money(0))],
    ["negative limit", spendOf(money(500), money(-100))],
    ["non-USD limit", spendOf(money(500), money(1_000, "EUR"))],
    ["unsafe used minor units", spendOf(money(UNSAFE))],
    ["unsafe used exponent", spendOf(money(1, "USD", UNSAFE))],
    ["non-finite used divisor", spendOf(money(1, "USD", 309))],
    ["unsafe limit minor units", spendOf(money(1), money(UNSAFE))],
    ["unsafe limit exponent", spendOf(money(1), money(1, "USD", UNSAFE))],
    ["infinite fraction", spendOf(money(Number.MAX_SAFE_INTEGER, "USD", 0), money(1, "USD", 308))],
  ])("treats %s current spend as authoritative without falling back to legacy extra_usage", async (_name, spend) => {
    const { response } = await fetchUsage(() =>
      json({ five_hour: { utilization: 42 }, spend, extra_usage: legacy() }),
    );
    expect(response.report.windows).toEqual([FIVE_HOUR_42]);
  });

  test.each([
    ["absent spend with currency", { extra_usage: legacy({ decimal_places: 2, currency: "USD" }) }],
    ["null spend with currency", { spend: null, extra_usage: legacy({ decimal_places: 2, currency: "USD" }) }],
    ["absent spend defaulting to cents", { extra_usage: legacy() }],
  ])("falls back to legacy extra_usage for %s", async (_name, extra) => {
    const { response } = await fetchUsage(() => json({ five_hour: { utilization: 42 }, ...extra }));
    expect(response.report.windows).toEqual([
      FIVE_HOUR_42,
      extraRow({ used: 12.34, limit: 100, severity: "ok" }),
    ]);
  });

  test("honors non-default legacy decimal_places scaling", async () => {
    const extra_usage = legacy({ monthly_limit: 50_000, used_credits: 12_345, decimal_places: 3, currency: "usd" });
    const { response } = await fetchUsage(() => json({ five_hour: { utilization: 42 }, extra_usage }));
    expect(response.report.windows).toEqual([
      FIVE_HOUR_42,
      extraRow({ used: 12.345, limit: 50, severity: "ok" }),
    ]);
  });

  test.each([
    ["disabled gate", legacy({ is_enabled: false })],
    ["non-true gate", legacy({ is_enabled: "yes" })],
    ["missing monthly_limit", legacy({ monthly_limit: undefined })],
    ["non-USD currency", legacy({ currency: "EUR" })],
    ["invalid used", legacy({ used_credits: "invalid" })],
    ["fractional used", legacy({ used_credits: 1.5 })],
    ["unsafe used", legacy({ used_credits: UNSAFE })],
    ["fractional decimal_places", legacy({ decimal_places: 1.5 })],
    ["unsafe decimal_places", legacy({ decimal_places: UNSAFE })],
    ["non-finite decimal divisor", legacy({ decimal_places: 309 })],
    ["zero cap", legacy({ monthly_limit: 0, used_credits: 0 })],
    ["negative cap", legacy({ monthly_limit: -100, used_credits: 0 })],
  ])("rejects malformed legacy extra_usage: %s", async (_name, extra_usage) => {
    const { response } = await fetchUsage(() => json({ five_hour: { utilization: 42 }, extra_usage }));
    expect(response.report.windows).toEqual([FIVE_HOUR_42]);
  });
});

describe("anthropic upstream reader parity — retries and typed errors", () => {
  test("does not retry a 429 and maps its Retry-After to rateLimited", async () => {
    const { error, calls } = await errorFrom(() =>
      json({ error: "rate_limited" }, 429, { "retry-after": "1" }),
    );
    expect(error.kind).toBe("rateLimited");
    expect(error.retryAfterMs).toBe(1_000);
    expect(calls.map((call) => call.url)).toEqual([USAGE_URL]);
    expect(error.message).not.toContain(ACCESS);
  });

  test("maps 403 to permissionDenied without retrying", async () => {
    const { error, calls } = await errorFrom(() => json({ error: "forbidden" }, 403));
    expect(error.kind).toBe("permissionDenied");
    expect(calls.map((call) => call.url)).toEqual([USAGE_URL]);
    expect(error.message).not.toContain(ACCESS);
  });

  test("retries a 503 after its Retry-After delay and then succeeds", async () => {
    let usageAttempts = 0;
    const { response, calls } = await fetchUsage((call) => {
      if (call.url !== USAGE_URL) return json({ five_hour: null });
      usageAttempts += 1;
      return usageAttempts === 1
        ? json({}, 503, { "retry-after": "1" })
        : json(USAGE_PAYLOAD);
    });
    expect(calls.filter((call) => call.url === USAGE_URL)).toHaveLength(2);
    expect(response.status).toBe("ok");
    expect(response.report.windows.map((window) => window.id)).toEqual([
      "anthropic:5h",
      "anthropic:7d",
      "anthropic:7d:fable",
    ]);
  });

  test("aborts the retry wait at the request deadline and reports timeout", async () => {
    let usageCalls = 0;
    const startedAt = Date.now();
    const { error } = await errorFrom((call) => {
      if (call.url !== USAGE_URL) return json({ five_hour: null });
      usageCalls += 1;
      return json({}, 503, { "retry-after": "60" });
    }, usageRequest({ deadlineAtMs: NOW_MS + 50 }));
    expect(error.kind).toBe("timeout");
    expect(usageCalls).toBe(1);
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });

  test.each([
    ["SPA HTML 200", () => new Response("<!doctype html><title>gateway</title>", { status: 200, headers: { "content-type": "text/html" } })],
    ["empty 200", () => new Response("", { status: 200 })],
  ])("maps %s to malformedPayload without probing other paths", async (_name, response) => {
    const { error, calls } = await errorFrom(() => response());
    expect(error.kind).toBe("malformedPayload");
    expect(calls.map((call) => call.url)).toEqual([USAGE_URL]);
  });
});
