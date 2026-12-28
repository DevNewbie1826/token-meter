/**
 * Post-switch wire answers for xai-oauth, built from every case in the
 * upstream answer file bridge/upstream/answers/xai-oauth-usage.test.ts.txt
 * through the connector entry the helper uses (xaiOauthConnector.fetchUsage).
 * Fields 1.3.0 cannot carry (metadata, notes, ranking strategy) are asserted
 * only where they exist on the wire; amounts include remaining because the
 * exact upstream copy reports it.
 */
import { describe, expect, test } from "bun:test";
import { xaiOauthConnector } from "../src/providers/xai-oauth";
import { BridgeError } from "../src/protocol";
import type { BridgeCredential, BridgeErrorKind, UsageWindow } from "../src/protocol";
import type { Fetcher } from "../src/connectors/provider-http";
import { buildUsageRequest } from "./helpers";

const USER_ID = "cf12ecb5-cca4-4ba0-9f02-298071a2d052";
const DAY = 24 * 60 * 60 * 1000;
const ACCESS_TOKEN = [{ alg: "none", typ: "JWT" }, { sub: USER_ID }]
  .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
  .concat("sig")
  .join(".");
const REFRESH_TOKEN = "refresh-fixture";
const CREDITS_URL = "https://cli-chat-proxy.grok.com/v1/billing?format=credits";
const MONTHLY_URL = "https://cli-chat-proxy.grok.com/v1/billing";
const USERINFO_URL = "https://auth.x.ai/oauth2/userinfo";
const UNREAD: UsageWindow = { id: "unread:1", unit: "unknown", severity: "unknown" };

/** Weekly period spanning startDays..endDays from now (upstream answer helper). */
const weeklyPeriod = (startDays: number, endDays: number) => ({
  start: new Date(Date.now() + startDays * DAY).toISOString(),
  end: new Date(Date.now() + endDays * DAY).toISOString(),
  type: "USAGE_PERIOD_TYPE_WEEKLY",
});

const weeklyPayload = (overrides: Record<string, unknown> = {}) => ({
  config: {
    creditUsagePercent: 18,
    currentPeriod: weeklyPeriod(-5, 2),
    productUsage: [
      { product: "GrokBuild", usagePercent: 16 },
      { product: "Api", usagePercent: 2 },
    ],
    ...overrides,
  },
});

/** Live unified-billing ?format=credits body: weekly period, no percents. */
const UNIFIED_CREDITS = {
  currentPeriod: {
    type: "USAGE_PERIOD_TYPE_WEEKLY",
    start: "2026-07-23T11:11:10.769917+00:00",
    end: "2026-07-30T11:11:10.769917+00:00",
  },
  onDemandCap: { val: 0 },
  onDemandUsed: { val: 0 },
  isUnifiedBillingUser: true,
  prepaidBalance: { val: 0 },
  topUpMethod: "TOP_UP_METHOD_SAVED_PAYMENT_METHOD",
  billingPeriodStart: "2026-07-23T11:11:10.769917+00:00",
  billingPeriodEnd: "2026-07-30T11:11:10.769917+00:00",
};

/** Default billing URL body for unified accounts (monthly included quota). */
const unifiedMonthly = (overrides: Record<string, unknown> = {}) => ({
  config: {
    monthlyLimit: { val: 15000 },
    used: { val: 10548 },
    onDemandCap: { val: 0 },
    billingPeriodStart: "2026-07-01T00:00:00+00:00",
    billingPeriodEnd: "2026-08-01T00:00:00+00:00",
    history: [],
    ...overrides,
  },
});

type CredentialOptions = {
  readonly expiresAtMs?: number;
  readonly refresh?: string;
  readonly accountId?: string;
  readonly email?: string;
};

function oauthCredential(options: CredentialOptions = {}): BridgeCredential {
  return {
    kind: "oauth",
    secret: ACCESS_TOKEN,
    oauth: {
      access: ACCESS_TOKEN,
      ...(options.refresh === undefined ? { refresh: REFRESH_TOKEN } : options.refresh === "" ? {} : { refresh: options.refresh }),
      ...(options.expiresAtMs === undefined ? { expiresAtMs: Date.now() + 3_600_000 } : { expiresAtMs: options.expiresAtMs }),
      ...(options.accountId === undefined && options.email === undefined
        ? {}
        : {
            identity: {
              ...(options.accountId === undefined ? {} : { accountId: options.accountId }),
              ...(options.email === undefined ? {} : { email: options.email }),
            },
          }),
    },
  };
}

async function expectKind(action: () => Promise<unknown>, kind: BridgeErrorKind): Promise<BridgeError> {
  try {
    await action();
  } catch (error) {
    expect(error).toBeInstanceOf(BridgeError);
    expect((error as BridgeError).kind).toBe(kind);
    return error as BridgeError;
  }
  throw new Error(`expected BridgeError ${kind}`);
}

function read(fetcher: Fetcher, credential: BridgeCredential = oauthCredential(), nowMs: number = Date.now()) {
  return xaiOauthConnector.fetchUsage({
    request: buildUsageRequest({
      providerId: "xai-oauth",
      connectorId: "xai-oauth",
      credential,
      requestedAtMs: nowMs,
      deadlineAtMs: nowMs + 10_000,
    }),
    fetcher,
    nowMs,
  });
}

interface BillingCall {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly redirect?: RequestInit["redirect"];
}

/** Upstream answer billing fetch: credits for ?format=credits, monthly otherwise. */
function billingFetch(
  credits: unknown,
  monthly: unknown = credits,
  options: { readonly userinfo?: () => Response } = {},
): { fetch: Fetcher; calls: BillingCall[] } {
  const calls: BillingCall[] = [];
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetch: Fetcher = async (url, init) => {
    const headers: Record<string, string> = {};
    const raw = init.headers;
    if (raw instanceof Headers) raw.forEach((value, key) => { headers[key.toLowerCase()] = value; });
    else if (raw !== undefined) {
      for (const key in raw as Record<string, string>) headers[key.toLowerCase()] = (raw as Record<string, string>)[key]!;
    }
    calls.push({ url, headers, ...(init.redirect === undefined ? {} : { redirect: init.redirect }) });
    if (url === USERINFO_URL) return options.userinfo === undefined ? json({ sub: USER_ID, email: "user@example.com" }) : options.userinfo();
    const payload = url.includes("format=credits") ? credits : monthly;
    return payload === null ? new Response("internal error", { status: 500 }) : json(payload);
  };
  return { fetch, calls };
}

const billingCalls = (calls: readonly BillingCall[]) => calls.filter((call) => call.url.includes("/v1/billing"));

describe("xai-oauth upstream answer: weekly and monthly shapes", () => {
  test("accepts an OAuth credential and refuses an API-key fallback", async () => {
    const { fetch } = billingFetch(weeklyPayload());
    const response = await read(fetch);
    expect(response.report.windows.map((window) => window.id)).toEqual([
      "xai-oauth:credits:1w",
      "xai-oauth:product:grokbuild:1w",
      "xai-oauth:product:api:1w",
    ]);
    await expectKind(() => read(fetch, { kind: "apiKey", secret: ACCESS_TOKEN }), "invalidPolicy");
  });

  test("maps weekly credit and product usage with CLI-aligned billing headers", async () => {
    const payload = weeklyPayload();
    const { fetch, calls } = billingFetch(payload);
    const nowMs = Date.now();
    const response = await read(fetch, oauthCredential(), nowMs);
    const reset = Date.parse(payload.config.currentPeriod.end);

    expect(response.report.windows).toEqual([
      {
        id: "xai-oauth:credits:1w", label: "SuperGrok Weekly Credits", unit: "percent",
        resolvedFraction: 0.18, severity: "ok", used: 18, limit: 100, remaining: 82, resetsAtMs: reset,
      },
      {
        id: "xai-oauth:product:grokbuild:1w", label: "Grok Build (Weekly)", unit: "percent",
        resolvedFraction: 0.16, severity: "ok", used: 16, limit: 100, remaining: 84, resetsAtMs: reset,
      },
      {
        id: "xai-oauth:product:api:1w", label: "API (Weekly)", unit: "percent",
        resolvedFraction: 0.02, severity: "ok", used: 2, limit: 100, remaining: 98, resetsAtMs: reset,
      },
    ]);
    // 1.3.0 carries no metadata (accountId/email/billingKind are not on the wire).
    expect("metadata" in response.report).toBe(false);
    expect(billingCalls(calls)).toEqual([
      {
        url: CREDITS_URL,
        headers: {
          authorization: `Bearer ${ACCESS_TOKEN}`,
          accept: "application/json",
          "x-xai-token-auth": "xai-grok-cli",
        },
        redirect: "error",
      },
    ]);
    expect(JSON.stringify(response)).not.toContain(ACCESS_TOKEN);
  });

  test.each([
    [
      "weekly",
      weeklyPayload({ onDemandCap: { val: 50 }, onDemandUsed: { val: 10 } }),
      undefined,
      10,
      50,
    ],
    [
      "unified monthly",
      { config: UNIFIED_CREDITS },
      unifiedMonthly({ onDemandCap: { val: 100 }, onDemandUsed: { val: 25 } }),
      25,
      100,
    ],
  ] as const)("maps a positive %s on-demand cap", async (_, credits, monthly, used, limit) => {
    const { fetch } = billingFetch(credits, monthly);
    const report = await read(fetch);
    const last = report.report.windows.at(-1);
    expect(last).toMatchObject({
      id: "xai-oauth:on-demand",
      label: "On-demand",
      unit: "unknown",
      used,
      limit,
      remaining: limit - used,
      resolvedFraction: used / limit,
      severity: "ok",
    });
    expect(last?.resetsAtMs).toBeUndefined();
  });

  test("still reports usage when the weekly period has just ended", async () => {
    const currentPeriod = { ...weeklyPeriod(-8, 0), end: new Date(Date.now() - 60_000).toISOString() };
    const { fetch } = billingFetch(weeklyPayload({ currentPeriod }));
    const report = await read(fetch);
    expect(report.report.windows[0]).toMatchObject({
      id: "xai-oauth:credits:1w",
      used: 18,
      limit: 100,
      remaining: 82,
      resolvedFraction: 0.18,
      resetsAtMs: Date.parse(currentPeriod.end),
    });
  });

  test("rejects an expired weekly period when creditUsagePercent is omitted", async () => {
    const currentPeriod = { ...weeklyPeriod(-8, 0), end: new Date(Date.now() - 60_000).toISOString() };
    const { fetch } = billingFetch({ config: { currentPeriod } });
    await expectKind(() => read(fetch), "noData");
  });

  test("reports zero usage when the weekly period is active but creditUsagePercent is omitted (fresh reset)", async () => {
    const currentPeriod = weeklyPeriod(-1, 6);
    const { fetch, calls } = billingFetch({
      config: { currentPeriod, isUnifiedBillingUser: true, onDemandCap: { val: 0 }, onDemandUsed: { val: 0 } },
    });
    const response = await read(fetch);
    expect(response.report.windows).toEqual([
      {
        id: "xai-oauth:credits:1w", label: "SuperGrok Weekly Credits", unit: "percent",
        resolvedFraction: 0, severity: "ok", used: 0, limit: 100, remaining: 100,
        resetsAtMs: Date.parse(currentPeriod.end),
      },
    ]);
    expect(billingCalls(calls).map((call) => call.url)).toEqual([CREDITS_URL, MONTHLY_URL]);
  });

  test.each([
    ["inferred weekly usage when the monthly probe fails", { config: { currentPeriod: weeklyPeriod(-1, 6), isUnifiedBillingUser: true } }, null, "upstreamError"],
    [
      "inferred weekly usage when the monthly config is malformed",
      { config: { currentPeriod: weeklyPeriod(-1, 6), isUnifiedBillingUser: true } },
      { config: { isUnifiedBillingUser: true, monthlyLimit: { val: 15000 } } },
      "malformedPayload",
    ],
    [
      "inferred weekly usage without monthly quota evidence",
      { config: { currentPeriod: weeklyPeriod(-1, 6), isUnifiedBillingUser: true } },
      { config: { isUnifiedBillingUser: true } },
      "noData",
    ],
    [
      "unusable credits and monthly shapes",
      { config: { isUnifiedBillingUser: true, onDemandCap: { val: 0 } } },
      { config: { isUnifiedBillingUser: true, monthlyLimit: { val: 0 }, used: { val: 0 } } },
      "noData",
    ],
  ] as const)("refuses %s", async (_, credits, monthly, kind) => {
    const { fetch, calls } = billingFetch(credits, monthly);
    const error = await expectKind(() => read(fetch), kind);
    expect(error.message).not.toContain(ACCESS_TOKEN);
    expect(billingCalls(calls).map((call) => call.url)).toEqual([CREDITS_URL, MONTHLY_URL]);
  });

  test("falls back to monthly included quota when credits has no percent fields", async () => {
    const { fetch, calls } = billingFetch({ config: UNIFIED_CREDITS }, unifiedMonthly());
    const response = await read(fetch, oauthCredential({ accountId: "stored-account", email: "stored@example.com" }));
    // Stored account/email: no userinfo request at all.
    expect(calls.map((call) => call.url)).toEqual([CREDITS_URL, MONTHLY_URL]);
    expect(response.report.windows).toEqual([
      {
        id: "xai-oauth:included:1mo",
        label: "SuperGrok Monthly Included",
        unit: "unknown",
        resolvedFraction: 10548 / 15000,
        severity: "ok",
        used: 10548,
        limit: 15000,
        remaining: 4452,
        resetsAtMs: Date.parse("2026-08-01T00:00:00+00:00"),
      },
    ]);
  });

  test("shows a used-up month alone, and beside weekly credits only when their share is told", async () => {
    const credits = { config: { ...UNIFIED_CREDITS, currentPeriod: weeklyPeriod(-1, 6) } };
    const monthlyEnd = new Date(Date.now() + 3 * DAY).toISOString();
    const monthly = unifiedMonthly({
      monthlyLimit: { val: 9516 },
      used: { val: 9624 },
      billingPeriodStart: new Date(Date.now() - 27 * DAY).toISOString(),
      billingPeriodEnd: monthlyEnd,
    });
    const stored = oauthCredential({ email: "stored@example.com" });
    const usage = async (creditsPayload: unknown) => {
      const { fetch } = billingFetch(creditsPayload, monthly);
      return read(fetch, stored);
    };

    const overLimit = await usage(credits);
    expect(overLimit.report.windows).toHaveLength(1);
    expect(overLimit.report.windows[0]).toMatchObject({
      id: "xai-oauth:included:1mo",
      label: "SuperGrok Monthly Included",
      unit: "unknown",
      used: 9624,
      limit: 9516,
      remaining: 0,
      severity: "exhausted",
      resetsAtMs: Date.parse(monthlyEnd),
    });
    expect(overLimit.report.windows[0]?.resolvedFraction).toBeCloseTo(9624 / 9516, 12);

    const monthlyOnly = await usage({ config: { isUnifiedBillingUser: true } });
    expect(monthlyOnly.report.windows).toEqual(overLimit.report.windows);

    const explicitWeekly = await usage({ config: { ...credits.config, creditUsagePercent: 2 } });
    expect(explicitWeekly.report.windows.map((window) => window.id)).toEqual([
      "xai-oauth:credits:1w",
      "xai-oauth:included:1mo",
    ]);
    expect(explicitWeekly.report.windows[0]).toMatchObject({ used: 2, limit: 100, remaining: 98, severity: "ok" });
    expect(explicitWeekly.report.windows[1]).toMatchObject({ used: 9624, limit: 9516, remaining: 0, severity: "exhausted" });
  });

  test("merges weekly credits with monthly included when unified account returns both", async () => {
    const credits = {
      config: {
        ...UNIFIED_CREDITS,
        creditUsagePercent: 2,
        productUsage: [{ product: "Api", usagePercent: 2 }],
      },
    };
    const { fetch, calls } = billingFetch(credits, unifiedMonthly());
    const response = await read(fetch, oauthCredential({ email: "stored@example.com" }));
    const weeklyReset = Date.parse(UNIFIED_CREDITS.currentPeriod.end);

    expect(billingCalls(calls).map((call) => call.url)).toEqual([CREDITS_URL, MONTHLY_URL]);
    expect(response.report.windows).toEqual([
      {
        id: "xai-oauth:credits:1w", label: "SuperGrok Weekly Credits", unit: "percent",
        resolvedFraction: 0.02, severity: "ok", used: 2, limit: 100, remaining: 98, resetsAtMs: weeklyReset,
      },
      {
        id: "xai-oauth:product:api:1w", label: "API (Weekly)", unit: "percent",
        resolvedFraction: 0.02, severity: "ok", used: 2, limit: 100, remaining: 98, resetsAtMs: weeklyReset,
      },
      {
        id: "xai-oauth:included:1mo", label: "SuperGrok Monthly Included", unit: "unknown",
        resolvedFraction: 10548 / 15000, severity: "ok", used: 10548, limit: 15000, remaining: 4452,
        resetsAtMs: Date.parse("2026-08-01T00:00:00+00:00"),
      },
    ]);
  });

  test("skips an expired OAuth token without a request and refuses a rejected billing login", async () => {
    const nowMs = Date.now();
    const expired = billingFetch(weeklyPayload());
    const expiredError = await expectKind(
      () => read(expired.fetch, oauthCredential({ expiresAtMs: nowMs - 1 }), nowMs),
      "authRequired",
    );
    expect(expiredError.message).not.toContain(ACCESS_TOKEN);
    expect(expired.calls).toEqual([]);

    const calls: string[] = [];
    const refusing: Fetcher = async (url) => {
      calls.push(url);
      return new Response("denied", { status: 403 });
    };
    const refused = await expectKind(() => read(refusing), "permissionDenied");
    expect(refused.message).not.toContain(ACCESS_TOKEN);
    expect(billingCalls(calls.map((url) => ({ url, headers: {} }))).map((call) => call.url)).toEqual([CREDITS_URL]);
  });
});

describe("xai-oauth upstream answer: refused login, waiting time and one failed call", () => {
  test("refuses a login the reader will not use, without a billing request", async () => {
    const calls: string[] = [];
    const fetcher: Fetcher = async (url) => {
      calls.push(url);
      return Response.json(weeklyPayload());
    };
    await expectKind(() => read(fetcher, { kind: "apiKey", secret: "invented-key" }), "invalidPolicy");
    const nowMs = Date.now();
    await expectKind(() => read(fetcher, oauthCredential({ expiresAtMs: nowMs - 1 }), nowMs), "authRequired");
    expect(calls).toEqual([]);
  });

  test("keeps 429 Retry-After as rateLimited", async () => {
    const calls: string[] = [];
    const fetcher: Fetcher = async (url) => {
      calls.push(url);
      return Response.json({}, { status: 429, headers: { "retry-after": "19" } });
    };
    const error = await expectKind(
      () => read(fetcher, oauthCredential({ email: "stored@example.com" })),
      "rateLimited",
    );
    expect(error.retryAfterMs).toBe(19_000);
    expect(error.message).not.toContain(ACCESS_TOKEN);
    expect(calls).toEqual([CREDITS_URL]);
  });

  test.each([
    [401, "authRequired", 200], [403, "permissionDenied", 200], [429, "rateLimited", 200],
    [401, "authRequired", 500], [403, "permissionDenied", 500], [429, "rateLimited", 500],
  ] as const)("a %i of the monthly address is told as %s, credits answered %i", async (status, kind, creditsStatus) => {
    const fetcher: Fetcher = async (url) =>
      url === MONTHLY_URL
        ? Response.json({}, { status, headers: { "retry-after": "19" } })
        : Response.json({ config: { ...weeklyPayload().config, isUnifiedBillingUser: true } }, { status: creditsStatus });
    const error = await expectKind(() => read(fetcher, oauthCredential({ email: "stored@example.com", refresh: "" })), kind);
    if (status === 429) expect(error.retryAfterMs).toBe(19_000);
  });

  test("reports one failed billing call as an unread limit beside the other answer", async () => {
    const stored = oauthCredential({ email: "stored@example.com" });

    const creditsDown = billingFetch(null, unifiedMonthly());
    let response = await read(creditsDown.fetch, stored);
    expect(response.report.windows.map((window) => window.id)).toEqual(["xai-oauth:included:1mo", "unread:1"]);
    expect(response.report.windows.at(-1)).toEqual(UNREAD);
    expect(creditsDown.calls.map((call) => call.url)).toEqual([CREDITS_URL, MONTHLY_URL]);

    const credits = { config: { ...weeklyPayload().config, isUnifiedBillingUser: true } };
    const monthlyDown = billingFetch(credits, null);
    response = await read(monthlyDown.fetch, stored);
    expect(response.report.windows.map((window) => window.id)).toEqual([
      "xai-oauth:credits:1w",
      "xai-oauth:product:grokbuild:1w",
      "xai-oauth:product:api:1w",
      "unread:1",
    ]);
    expect(response.report.windows.at(-1)).toEqual(UNREAD);
    expect(monthlyDown.calls.map((call) => call.url)).toEqual([CREDITS_URL, MONTHLY_URL]);
  });

  test("a failed userinfo call is extra and adds no unread limit", async () => {
    const { fetch, calls } = billingFetch(weeklyPayload(), undefined, {
      userinfo: () => new Response("", { status: 500 }),
    });
    const response = await read(fetch);
    expect(response.report.windows.map((window) => window.id)).toEqual([
      "xai-oauth:credits:1w",
      "xai-oauth:product:grokbuild:1w",
      "xai-oauth:product:api:1w",
    ]);
    expect(calls.map((call) => call.url)).toEqual([USERINFO_URL, CREDITS_URL]);
  });
});
