/**
 * The GitHub Copilot reader through the entry that the helper calls. The
 * answers follow the upstream suite
 * (bridge/upstream/answers/github-copilot-usage.test.ts.txt). The outcomes are
 * ours: the quota address is asked first, billing only stands in for it, and
 * the login name is not looked up for an OAuth login.
 */

import { describe, expect, test } from "bun:test";
import { githubCopilotConnector } from "../src/providers/github-copilot";
import { BridgeError, PROTOCOL_VERSION } from "../src/protocol";
import type {
  BridgeCredential,
  BridgeErrorKind,
  BridgeSuccessResponse,
  OAuthCredential,
  UsageWindow,
} from "../src/protocol";
import type { Fetcher } from "../src/connectors/provider-http";
import { buildUsageRequest, mockFetcher } from "./helpers";

const NOW_MS = 1787011200500;
const STATIC_TOKEN = "gh-test";
const OAUTH_TOKEN = "ghu-test";
const USER_URL = "https://api.github.com/user";
const BILLING_URL = "https://api.github.com/users/octocat/settings/billing/premium_request/usage";
const QUOTA_URL = "https://api.github.com/copilot_internal/user";
const PREMIUM = "copilot:premium";
const CHAT = "copilot:chat";
const GROK = "copilot:model:grok-4.6";
const RESET_MS = Date.parse("2026-12-01");

interface BillingItem {
  sku: string;
  unitType?: string;
  model?: string;
  grossQuantity: number;
  netQuantity?: number;
  limit?: number;
}

const CREDIT_ITEM: BillingItem = {
  sku: "Copilot Premium Request",
  unitType: "AI_CREDITS",
  grossQuantity: 1125,
  netQuantity: 1125,
  limit: 1500,
};

const REQUEST_ITEM: BillingItem = { ...CREDIT_ITEM, unitType: "REQUESTS", limit: 300 };

function billingPayload(items: readonly BillingItem[]): Record<string, unknown> {
  return { timePeriod: { year: 2026, month: 10 }, user: "octocat", usageItems: items };
}

const DEFAULT_INTERNAL_BODY = {
  copilot_plan: "individual",
  quota_snapshots: {
    premium_interactions: { entitlement: 300, remaining: 100, percent_remaining: 33, unlimited: false },
  },
};

const premium = { entitlement: 50000, remaining: 25183, percent_remaining: 50.3, unlimited: false };
const tokenBilled = {
  copilot_plan: "business",
  quota_reset_date: "2026-12-01",
  token_based_billing: true,
  quota_snapshots: {
    chat: { entitlement: 0, remaining: 0, percent_remaining: 100, unlimited: true, token_based_billing: true },
    premium_interactions: { ...premium, overage_count: 12, token_based_billing: true },
  },
};
const bounded = { entitlement: 100, remaining: 40, percent_remaining: 40, unlimited: false };

type Outcome = number | Error;
type EndpointOutcomes = {
  readonly user?: Outcome;
  readonly userBody?: unknown;
  readonly billing?: Outcome;
  readonly billingBody?: unknown;
  readonly internal: Outcome;
  readonly internalBody?: unknown;
};

type RecordedCall = {
  readonly url: string;
  readonly method: string;
  readonly init: RequestInit;
};

type RecordingFetcher = Fetcher & { readonly calls: readonly RecordedCall[] };

/** Same endpoint answers as the upstream test helper; records every call. */
function endpointFetch(outcomes: EndpointOutcomes): RecordingFetcher {
  const calls: RecordedCall[] = [];
  const respond = (outcome: Outcome, body: unknown): Response => {
    if (outcome instanceof Error) throw outcome;
    return outcome === 200
      ? Response.json(body)
      : new Response("Bad credentials", { status: outcome, statusText: "Unauthorized" });
  };
  const fetchImpl: Fetcher = async (url, init) => {
    calls.push({ url, method: init.method ?? "GET", init });
    if (url.includes("/settings/billing/premium_request/usage")) {
      return respond(outcomes.billing ?? 404, outcomes.billingBody ?? billingPayload([REQUEST_ITEM]));
    }
    if (url.endsWith("/copilot_internal/user")) {
      return respond(outcomes.internal, outcomes.internalBody ?? DEFAULT_INTERNAL_BODY);
    }
    if (url.endsWith("/user")) {
      return respond(outcomes.user ?? 200, "userBody" in outcomes ? outcomes.userBody : { login: "octocat" });
    }
    throw new Error(`unexpected Copilot answer route: ${url}`);
  };
  return Object.assign(fetchImpl, { calls });
}

const API_KEY_CREDENTIAL: BridgeCredential = { kind: "apiKey", secret: STATIC_TOKEN };
const OAUTH_CREDENTIAL: OAuthCredential = {
  kind: "oauth",
  secret: OAUTH_TOKEN,
  oauth: { access: OAUTH_TOKEN, refresh: OAUTH_TOKEN },
};

function usageRequestFor(
  credential: BridgeCredential,
  overrides: Parameters<typeof buildUsageRequest>[0] = {},
) {
  return buildUsageRequest({
    providerId: "github-copilot",
    connectorId: "github-copilot",
    credential,
    ...overrides,
  });
}

async function fetchWith(credential: BridgeCredential, fetcher: Fetcher): Promise<BridgeSuccessResponse> {
  return await githubCopilotConnector.fetchUsage({
    request: usageRequestFor(credential),
    fetcher,
    nowMs: NOW_MS,
  });
}

function secretsFor(credential: BridgeCredential): readonly string[] {
  if (credential.kind === "none") return [];
  if (credential.kind === "oauth") {
    return [
      ...new Set([
        credential.secret,
        credential.oauth.access,
        ...(credential.oauth.refresh === undefined ? [] : [credential.oauth.refresh]),
      ]),
    ];
  }
  return [credential.secret];
}

async function errorOf(promise: Promise<unknown>): Promise<BridgeError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(BridgeError);
    return error as BridgeError;
  }
  throw new Error("expected a typed BridgeError");
}

async function expectKind(
  promise: Promise<unknown>,
  kind: BridgeErrorKind,
  secrets: readonly string[],
): Promise<BridgeError> {
  const error = await errorOf(promise);
  expect(error.kind).toBe(kind);
  for (const secret of secrets) {
    expect(error.message).not.toContain(secret);
  }
  return error;
}

function windowById(response: BridgeSuccessResponse, id: string): UsageWindow {
  const window = response.report.windows.find((entry) => entry.id === id);
  if (window === undefined) {
    throw new Error(`missing window ${id}; got [${response.report.windows.map((entry) => entry.id).join(", ")}]`);
  }
  return window;
}

function headerRecord(call: RecordedCall): Record<string, string> {
  return Object.fromEntries(new Headers(call.init.headers)) as Record<string, string>;
}

function expectNoSecretInResponse(response: BridgeSuccessResponse, secrets: readonly string[]): void {
  const encoded = JSON.stringify(response);
  for (const secret of secrets) {
    expect(encoded).not.toContain(secret);
  }
}

describe("github-copilot post-switch — upstream billing unit answers", () => {
  const cases: readonly (readonly [string, BillingItem, string, UsageWindow])[] = [
    [
      "an AI-credit allowance",
      CREDIT_ITEM,
      PREMIUM,
      {
        id: PREMIUM,
        label: "AI Credits",
        windowSeconds: 2_592_000,
        unit: "credits",
        resolvedFraction: 1125 / 1500,
        severity: "ok",
        used: 1125,
        limit: 1500,
        remaining: 375,
      },
    ],
    [
      "a credit-billed model row",
      { ...CREDIT_ITEM, model: "grok-4.6", sku: "Copilot AI Credits" },
      GROK,
      {
        id: GROK,
        label: "grok-4.6",
        windowSeconds: 2_592_000,
        unit: "credits",
        resolvedFraction: 1125 / 1500,
        severity: "ok",
        used: 1125,
        limit: 1500,
        remaining: 375,
      },
    ],
    [
      "a request-billed allowance",
      REQUEST_ITEM,
      PREMIUM,
      {
        id: PREMIUM,
        label: "Premium Requests",
        windowSeconds: 2_592_000,
        unit: "requests",
        resolvedFraction: 1125 / 300,
        severity: "exhausted",
        used: 1125,
        limit: 300,
        remaining: 0,
      },
    ],
    [
      "a request-billed model row",
      { ...REQUEST_ITEM, model: "grok-4.6", sku: "Copilot Premium Request Model Detail" },
      GROK,
      {
        id: GROK,
        label: "grok-4.6",
        windowSeconds: 2_592_000,
        unit: "requests",
        resolvedFraction: 1125 / 300,
        severity: "exhausted",
        used: 1125,
        limit: 300,
        remaining: 0,
      },
    ],
    [
      "an item naming no unit",
      { sku: "Copilot Premium Request", grossQuantity: 40, netQuantity: 40, limit: 300 },
      PREMIUM,
      {
        id: PREMIUM,
        label: "Premium Requests",
        windowSeconds: 2_592_000,
        unit: "requests",
        resolvedFraction: 40 / 300,
        severity: "ok",
        used: 40,
        limit: 300,
        remaining: 260,
      },
    ],
    [
      "an unrecognised unit",
      { ...CREDIT_ITEM, unitType: "SOME_FUTURE_UNIT" },
      PREMIUM,
      {
        id: PREMIUM,
        label: "Premium Requests",
        windowSeconds: 2_592_000,
        unit: "requests",
        resolvedFraction: 1125 / 1500,
        severity: "ok",
        used: 1125,
        limit: 1500,
        remaining: 375,
      },
    ],
    [
      "a mixed-case credit unit",
      { ...CREDIT_ITEM, unitType: "ai-credits" },
      PREMIUM,
      {
        id: PREMIUM,
        label: "AI Credits",
        windowSeconds: 2_592_000,
        unit: "credits",
        resolvedFraction: 1125 / 1500,
        severity: "ok",
        used: 1125,
        limit: 1500,
        remaining: 375,
      },
    ],
  ];

  test.each(cases)("reports %s with the unit the item names", async (_name, item, id, expected) => {
    const fetcher = endpointFetch({ billing: 200, billingBody: billingPayload([item]), internal: 404 });
    const response = await fetchWith(API_KEY_CREDENTIAL, fetcher);
    expect(windowById(response, id)).toEqual(expected);
    // The total counts premium requests; without one there is no total.
    expect(response.report.windows.map((window) => window.id)).toEqual([...(item.sku.includes("Premium") ? [PREMIUM] : []), ...(item.model === undefined ? [] : [GROK])]);
    expect(response.report.productKind).toBe("billingUsage");
    expect(response.report.sourceKind).toBe("documentedApi");
    expect(response.report.connectorVersion).toBe("github-copilot-1");
    expectNoSecretInResponse(response, [STATIC_TOKEN]);
  });

  test("sends the upstream GitHub REST headers and keeps the 1.3.0 envelope and account ids", async () => {
    const fetcher = endpointFetch({ billing: 200, billingBody: billingPayload([CREDIT_ITEM]), internal: 404 });
    const request = usageRequestFor(API_KEY_CREDENTIAL);
    const response = await githubCopilotConnector.fetchUsage({ request, fetcher, nowMs: NOW_MS });

    expect(fetcher.calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `GET ${QUOTA_URL}`,
      `GET ${USER_URL}`,
      `GET ${BILLING_URL}`,
    ]);
    const [, userCall, billingCall] = fetcher.calls;
    if (!userCall || !billingCall) throw new Error("expected /user and billing calls");
    const githubRestHeaders = {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${STATIC_TOKEN}`,
      "x-github-api-version": "2022-11-28",
    };
    expect(headerRecord(userCall)).toEqual(githubRestHeaders);
    expect(headerRecord(billingCall)).toEqual(githubRestHeaders);

    expect(response.schemaVersion).toBe(PROTOCOL_VERSION);
    expect(response.schemaVersion).toBe("1.3.0");
    expect(response.requestId).toBe(request.requestId);
    expect(response.providerId).toBe("github-copilot");
    expect(response.connectorId).toBe("github-copilot");
    expect(response.accountRef).toBe(request.accountRef);
    expect(response.status).toBe("ok");
    expect(response.completedAtMs).toBe(NOW_MS);
    expect(response.report.fetchedAtMs).toBe(NOW_MS);
  });
});

describe("github-copilot post-switch — upstream auth rejection answers", () => {
  const allRejectCases: readonly (readonly [string, BridgeCredential, EndpointOutcomes, BridgeErrorKind, readonly string[]])[] = [
    ["oauth internal 401", OAUTH_CREDENTIAL, { internal: 401 }, "authRequired", [QUOTA_URL]],
    ["oauth internal 403", OAUTH_CREDENTIAL, { internal: 403 }, "permissionDenied", [QUOTA_URL]],
    [
      "api key internal 401 then billing 401",
      API_KEY_CREDENTIAL,
      { billing: 401, internal: 401 },
      "authRequired",
      [QUOTA_URL, USER_URL, BILLING_URL],
    ],
    [
      "api key internal 401 then user 401",
      API_KEY_CREDENTIAL,
      { user: 401, internal: 401 },
      "authRequired",
      [QUOTA_URL, USER_URL],
    ],
  ];

  test.each(allRejectCases)(
    "throws a typed error for %s when every usage address rejects the token",
    async (_name, credential, outcomes, kind, expectedUrls) => {
      const fetcher = endpointFetch(outcomes);
      await expectKind(fetchWith(credential, fetcher), kind, secretsFor(credential));
      expect(fetcher.calls.map((call) => call.url)).toEqual([...expectedUrls]);
    },
  );

  test("an API key gets the limits of the quota address, and billing is not asked", async () => {
    const credential = API_KEY_CREDENTIAL;
    const fetcher = endpointFetch({ billing: 200, internal: 200 });
    const response = await fetchWith(credential, fetcher);
    expect(fetcher.calls.map((call) => call.url)).toEqual([QUOTA_URL]);
    const premiumWindow = windowById(response, PREMIUM);
    expect(premiumWindow).toMatchObject({
      label: "Premium Requests",
      unit: "requests",
      used: 200,
      limit: 300,
      remaining: 100,
      severity: "ok",
    });
    expect(premiumWindow.resolvedFraction).toBe(200 / 300);
    expect(response.report.windows.map((window) => window.id)).toEqual([PREMIUM]);
    expect(response.report.productKind).toBe("quota");
    expectNoSecretInResponse(response, secretsFor(credential));
  });

  const transientCases: readonly (readonly [string, BridgeCredential, EndpointOutcomes, BridgeErrorKind])[] = [
    ["oauth internal 503", OAUTH_CREDENTIAL, { internal: 503 }, "upstreamError"],
    ["oauth internal network TypeError", OAUTH_CREDENTIAL, { internal: new TypeError("fetch failed") }, "transport"],
    [
      "api key billing 401 internal 503",
      API_KEY_CREDENTIAL,
      { billing: 401, internal: 503 },
      "upstreamError",
    ],
    [
      "api key billing 404 internal 401",
      API_KEY_CREDENTIAL,
      { billing: 404, internal: 401 },
      "upstreamError",
    ],
    ["bare user 503 internal 401", API_KEY_CREDENTIAL, { user: 503, internal: 401 }, "upstreamError"],
    [
      "bare user network TypeError internal 401",
      API_KEY_CREDENTIAL,
      { user: new TypeError("fetch failed"), internal: 401 },
      "transport",
    ],
    [
      "bare user login null internal 401",
      API_KEY_CREDENTIAL,
      { userBody: { login: null }, internal: 401 },
      "malformedPayload",
    ],
  ];

  test.each(transientCases)("stays transient and throws a typed error for %s", async (_name, credential, outcomes, kind) => {
    const fetcher = endpointFetch(outcomes);
    const error = await expectKind(fetchWith(credential, fetcher), kind, secretsFor(credential));
    expect(["authRequired", "permissionDenied"]).not.toContain(error.kind);
  });
});

describe("github-copilot post-switch — upstream quota snapshot unit answers", () => {
  const cases: readonly (readonly [string, unknown, readonly string[], UsageWindow])[] = [
    [
      "a usage-based allowance as AI credits",
      tokenBilled,
      [PREMIUM],
      {
        id: PREMIUM,
        label: "AI Credits",
        windowSeconds: 2_592_000,
        unit: "credits",
        resolvedFraction: 24817 / 50000,
        severity: "ok",
        used: 24817,
        limit: 50000,
        remaining: 25183,
        resetsAtMs: RESET_MS,
      },
    ],
    [
      "an unflagged account in requests",
      undefined,
      [PREMIUM],
      {
        id: PREMIUM,
        label: "Premium Requests",
        unit: "requests",
        resolvedFraction: 200 / 300,
        severity: "ok",
        used: 200,
        limit: 300,
        remaining: 100,
      },
    ],
    [
      "a snapshot without its own flag by the account flag",
      {
        ...tokenBilled,
        quota_snapshots: { premium_interactions: { ...premium, entitlement: 1500, remaining: 1000 } },
      },
      [PREMIUM],
      {
        id: PREMIUM,
        label: "AI Credits",
        windowSeconds: 2_592_000,
        unit: "credits",
        resolvedFraction: 500 / 1500,
        severity: "ok",
        used: 500,
        limit: 1500,
        remaining: 1000,
        resetsAtMs: RESET_MS,
      },
    ],
    [
      "a bounded chat snapshot on an account flag in requests",
      { ...tokenBilled, quota_snapshots: { chat: bounded } },
      [CHAT],
      {
        id: CHAT,
        label: "Chat Requests",
        windowSeconds: 2_592_000,
        unit: "requests",
        resolvedFraction: 60 / 100,
        severity: "ok",
        used: 60,
        limit: 100,
        remaining: 40,
        resetsAtMs: RESET_MS,
      },
    ],
    [
      "a usage-billed chat snapshot in credits",
      {
        ...tokenBilled,
        token_based_billing: false,
        quota_snapshots: { chat: { ...bounded, token_based_billing: true } },
      },
      [CHAT],
      {
        id: CHAT,
        label: "Chat AI Credits",
        windowSeconds: 2_592_000,
        unit: "credits",
        resolvedFraction: 60 / 100,
        severity: "ok",
        used: 60,
        limit: 100,
        remaining: 40,
        resetsAtMs: RESET_MS,
      },
    ],
  ];

  test.each(cases)("reports %s", async (_name, internalBody, expectedIds, expectedWindow) => {
    const outcomes: EndpointOutcomes =
      internalBody === undefined ? { internal: 200 } : { internal: 200, internalBody };
    const fetcher = endpointFetch(outcomes);
    const response = await fetchWith(OAUTH_CREDENTIAL, fetcher);
    expect(response.report.windows.map((window) => window.id)).toEqual([...expectedIds]);
    expect(windowById(response, expectedWindow.id)).toEqual(expectedWindow);
    expect(response.report.productKind).toBe("quota");
    expect(response.report.sourceKind).toBe("privateApi");
    expect(response.report.connectorVersion).toBe("github-copilot-1");
    expectNoSecretInResponse(response, [OAUTH_TOKEN]);
  });

  test("sends the upstream quota headers and asks nothing else with an oauth login", async () => {
    const fetcher = endpointFetch({ internal: 200, internalBody: tokenBilled });
    await fetchWith(OAUTH_CREDENTIAL, fetcher);
    expect(fetcher.calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `GET ${QUOTA_URL}`,
    ]);
    const [quotaCall] = fetcher.calls;
    if (!quotaCall) throw new Error("expected a quota call");
    expect(headerRecord(quotaCall)).toEqual({
      accept: "application/json",
      authorization: `Bearer ${OAUTH_TOKEN}`,
      "content-type": "application/json",
      "user-agent": "copilot/1.0.82",
    });
  });
});

describe("github-copilot post-switch — preserved deadline", () => {
  test("maps a stalled upstream fetch to timeout at the request deadline", async () => {
    let seen: AbortSignal | undefined;
    const fetcher: Fetcher = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init.signal;
        if (signal === undefined || signal === null) {
          reject(new Error("missing abort signal"));
          return;
        }
        seen = signal;
        const abort = (): void => reject(new DOMException("The operation was aborted", "AbortError"));
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      });
    const request = usageRequestFor(OAUTH_CREDENTIAL, {
      requestedAtMs: NOW_MS,
      deadlineAtMs: NOW_MS + 25,
    });
    await expectKind(
      githubCopilotConnector.fetchUsage({ request, fetcher, nowMs: NOW_MS }),
      "timeout",
      secretsFor(OAUTH_CREDENTIAL),
    );
    expect(seen).toBeInstanceOf(AbortSignal);
  });

  test("billing stands in for a quota address without a limit, and is left out when it has no use to tell", async () => {
    const unlimited = { quota_snapshots: { premium_interactions: { entitlement: 0, remaining: 0, percent_remaining: 100, unlimited: true } } };
    const used = { sku: "Copilot Premium Request", netQuantity: 45, grossQuantity: 45 };
    const response = await fetchWith(API_KEY_CREDENTIAL, endpointFetch({ internal: 200, internalBody: unlimited, billing: 200, billingBody: billingPayload([used]) }));
    expect([response.report.productKind, ...response.report.windows.map(({ id, used: amount }) => `${id} ${amount}`)]).toEqual(["billingUsage", "copilot:premium 45"]);
    for (const [internal, kind] of [[200, "noData"], [404, "upstreamError"]] as const) {
      const outcomes = { internal, internalBody: unlimited, billing: 200, billingBody: billingPayload([]) };
      await expectKind(fetchWith(API_KEY_CREDENTIAL, endpointFetch(outcomes)), kind, [STATIC_TOKEN]);
    }
  });

  test("a quota address without a limit has proved the login: what billing refuses does not decide", async () => {
    const unlimited = { quota_snapshots: { premium_interactions: { entitlement: 0, remaining: 0, percent_remaining: 100, unlimited: true } } };
    for (const internalBody of [unlimited, { quota_snapshots: {} }]) {
      for (const refused of [{ billing: 401 }, { billing: 403 }, { billing: 500 }, { billing: 200, user: 401 }, { billing: 200, user: 403 }]) {
        await expectKind(fetchWith(API_KEY_CREDENTIAL, endpointFetch({ internal: 200, internalBody, ...refused })), "noData", [STATIC_TOKEN]);
      }
      await expectKind(fetchWith(API_KEY_CREDENTIAL, endpointFetch({ internal: 200, internalBody, billing: 429 })), "rateLimited", [STATIC_TOKEN]);
    }
  });

  test("beside a quota address that failed the monthly use is shown, and one limit counts as unread", async () => {
    for (const internal of [429, 503, new TypeError("fetch failed")]) {
      const { report } = await fetchWith(API_KEY_CREDENTIAL, endpointFetch({ internal, billing: 200 }));
      expect(report.windows.map(({ id }) => id)).toEqual([PREMIUM, "unread:1"]);
    }
    const { report } = await fetchWith(API_KEY_CREDENTIAL, endpointFetch({ internal: 404, billing: 200 }));
    expect(report.windows.map(({ id }) => id)).toEqual([PREMIUM]);
    await expectKind(fetchWith(API_KEY_CREDENTIAL, endpointFetch({ internal: 429, billing: 403 })), "rateLimited", [STATIC_TOKEN]);
  });

  test("a quota address that never answers leaves billing its time", async () => {
    const answers = endpointFetch({ internal: 200, billing: 200 });
    const fetcher: Fetcher = (url, init) => url === QUOTA_URL
      ? new Promise((_resolve, reject) => { init.signal?.addEventListener("abort", () => reject(init.signal?.reason)); })
      : answers(url, init);
    const { report } = await githubCopilotConnector.fetchUsage({
      request: usageRequestFor(API_KEY_CREDENTIAL, { requestedAtMs: NOW_MS, deadlineAtMs: NOW_MS + 400 }), fetcher, nowMs: NOW_MS,
    });
    expect(report.windows.map(({ id }) => id)).toEqual([PREMIUM, "unread:1"]);
  });

  test("a card without limits names the reason of the address that was asked last", async () => {
    for (const [internal, billing, kind] of [[403, 401, "authRequired"], [401, 403, "permissionDenied"]] as const) {
      await expectKind(fetchWith(API_KEY_CREDENTIAL, endpointFetch({ billing, internal })), kind, secretsFor(API_KEY_CREDENTIAL));
    }
  });
});
