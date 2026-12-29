import { afterAll, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pin from "../upstream/pin.json";
import { kimiCodeAuth, kimiCodeConnector, loginKimiCode } from "../src/providers/kimi-code";
import { BridgeError } from "../src/protocol";
import type { BridgeCredential, BridgeErrorKind, UsageWindow } from "../src/protocol";
import type { AuthEvent } from "../src/dispatch";
import type { Fetcher } from "../src/connectors/provider-http";
import { buildLoginRequest, buildUsageRequest, expectNoModelFields, mockFetcher } from "./helpers";
import type { MockResponse, RecordedCall } from "./helpers";

// Keep the install device-id file (X-Msh-Device-Id) inside a temp dir so the
// suite never touches the real ~/.omp/agent and stays deterministic.
const agentDir = mkdtempSync(join(tmpdir(), "kimi-code-test-agent-"));
const previousAgentDir = process.env["PI_CODING_AGENT_DIR"];
process.env["PI_CODING_AGENT_DIR"] = agentDir;
afterAll(() => {
  if (previousAgentDir === undefined) delete process.env["PI_CODING_AGENT_DIR"];
  else process.env["PI_CODING_AGENT_DIR"] = previousAgentDir;
  setSystemTime();
  rmSync(agentDir, { recursive: true, force: true });
});

const NOW_MS = 1787011200500;
// The unchanged upstream reader reads Date.now() (for expiry and ttl resets),
// so pin the wall clock to the request clock the tests assert against.
setSystemTime(new Date(NOW_MS));
const ACCESS = "kimi-first-access";
const REFRESH = "kimi-first-refresh";
const ACCESS_2 = "kimi-second-access";
const REFRESH_2 = "kimi-second-refresh";
const CLIENT_ID = "17e5f671-d194-4dfb-9706-5516cb48c098";
const DEVICE_AUTHORIZATION_URL = "https://auth.kimi.com/api/oauth/device_authorization";
const TOKEN_URL = "https://auth.kimi.com/api/oauth/token";
const USAGE_URL = "https://api.kimi.com/coding/v1/usages";
const OAUTH_EXPIRY_SKEW_MS = 5 * 60 * 1000;
const RESET_ISO = "2026-08-16T00:00:00Z";

/** Realistic OMP-shaped Kimi usages payload: aggregate + three limit spans. */
const USAGE_PAYLOAD = {
  usage: { name: "Weekly Quota", used: 40, limit: 100, reset_time: RESET_ISO },
  limits: [
    {
      name: "Kimi Code 5h quota",
      detail: { used: 9, limit: 10, remaining: 1, reset_at: NOW_MS + 3_600_000 },
      window: { duration: 300, timeUnit: "time_unit_minute", ttl: 5400 },
    },
    { detail: { limit: 5 }, window: { duration: 1, timeUnit: "time_unit_day" } },
    { used: 2, limit: 2, reset_in: 1800 },
  ],
};

const EXPECTED_WINDOWS: readonly UsageWindow[] = [
  {
    // The shared connection keeps the upstream limit id (provider:index).
    id: "kimi-code:0",
    windowSeconds: 604_800,
    unit: "unknown",
    resolvedFraction: 0.4,
    severity: "ok",
    used: 40,
    limit: 100,
    remaining: 60,
    resetsAtMs: Date.parse(RESET_ISO),
  },
  {
    // 300 time_unit_minute canonicalizes to the 5h burst span; the span
    // window's ttl reset wins over the detail row's reset_at (OMP rule).
    id: "kimi-code:1",
    label: "Kimi Code",
    windowSeconds: 18_000,
    unit: "unknown",
    resolvedFraction: 0.9,
    severity: "warning",
    used: 9,
    limit: 10,
    remaining: 1,
    resetsAtMs: NOW_MS + 5_400_000,
  },
  {
    id: "kimi-code:2",
    windowSeconds: 86_400,
    unit: "unknown",
    severity: "unknown",
    limit: 5,
  },
  {
    // No span window: row-level reset_in supplies the reset.
    id: "kimi-code:3",
    label: "Limit #3",
    unit: "unknown",
    resolvedFraction: 1,
    severity: "exhausted",
    used: 2,
    limit: 2,
    remaining: 0,
    resetsAtMs: NOW_MS + 1_800_000,
  },
];

function jsonResponse(body: unknown, status: number, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), { status, ...(headers !== undefined ? { headers } : {}) });
}

type OAuthOverrides = {
  readonly access?: string;
  readonly refresh?: string | null;
  readonly expiresAtMs?: number | null;
  readonly identity?: Record<string, string>;
};

function oauthCredential(overrides: OAuthOverrides = {}): BridgeCredential {
  const access = overrides.access ?? ACCESS;
  return {
    kind: "oauth",
    secret: access,
    oauth: {
      access,
      ...(overrides.refresh !== null ? { refresh: overrides.refresh ?? REFRESH } : {}),
      ...(overrides.expiresAtMs !== null
        ? { expiresAtMs: overrides.expiresAtMs ?? NOW_MS + 3_600_000 }
        : {}),
      refreshEndpoint: TOKEN_URL,
      clientId: CLIENT_ID,
      ...(overrides.identity !== undefined ? { identity: overrides.identity } : {}),
    },
  };
}

function usageRequest(overrides: Parameters<typeof buildUsageRequest>[0] = {}) {
  return buildUsageRequest({
    providerId: "kimi-code",
    connectorId: "kimi-code",
    credential: oauthCredential({ expiresAtMs: NOW_MS + 3_600_000 }),
    ...overrides,
  });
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

function makeAccessToken(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.unit-signature`;
}

describe("kimiCodeConnector", () => {
  test("fetches usages with Bearer access and maps the OMP normalization", async () => {
    expect(kimiCodeConnector.providerId).toBe("kimi-code");
    expect(kimiCodeConnector.connectorVersion).toBe("kimi-code-1");

    const fetcher = mockFetcher({ [`GET ${USAGE_URL}`]: { status: 200, body: USAGE_PAYLOAD } });
    const response = await kimiCodeConnector.fetchUsage({ request: usageRequest(), fetcher, nowMs: NOW_MS });

    expect(fetcher.calls.map((call) => `${call.method} ${call.url}`)).toEqual([`GET ${USAGE_URL}`]);
    const headers = new Headers(fetcher.calls[0]?.init.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${ACCESS}`);
    expect(headers.get("user-agent")).toBe(`KimiCLI/${pin.version}`);
    expect(headers.get("x-msh-platform")).toBe("kimi_cli");
    expect(headers.get("x-msh-version")).toBe(pin.version);
    expect(headers.get("x-msh-device-id")).toMatch(/^[0-9a-f]{32}$/);
    expect(headers.get("x-msh-device-model")).toMatch(/\S/);
    expect(headers.get("x-msh-device-name")).toMatch(/\S/);
    expect(headers.get("x-msh-os-version")).toMatch(/\S/);

    expect(response.status).toBe("ok");
    expect(response.completedAtMs).toBe(NOW_MS);
    expect(response.refreshedCredential).toBeUndefined();
    expect(response.report).toEqual({
      productKind: "quota",
      sourceKind: "firstPartyApi",
      fetchedAtMs: NOW_MS,
      connectorVersion: "kimi-code-1",
      windows: EXPECTED_WINDOWS,
    });
    expect(JSON.stringify(response)).not.toContain(ACCESS);
    expectNoModelFields(response);
  });

  test("rejects the wrong provider and missing credential, while accepting an API key", async () => {
    const fetcher = mockFetcher({ [`GET ${USAGE_URL}`]: { status: 200, body: USAGE_PAYLOAD } });
    await expectKind(
      () => kimiCodeConnector.fetchUsage({ request: usageRequest({ providerId: "other" }), fetcher, nowMs: NOW_MS }),
      "invalidProvider",
    );
    expect(fetcher.calls).toHaveLength(0);
    const { credential: _credential, ...missing } = usageRequest();
    await expectKind(
      () => kimiCodeConnector.fetchUsage({ request: missing, fetcher, nowMs: NOW_MS }),
      "missingCredential",
    );
    expect(fetcher.calls).toHaveLength(0);
    const response = await kimiCodeConnector.fetchUsage({
      request: usageRequest({ credential: { kind: "apiKey", secret: "km-secret" } }),
      fetcher,
      nowMs: NOW_MS,
    });
    expect(response.status).toBe("ok");
    expect(fetcher.calls.map((call) => `${call.method} ${call.url}`)).toEqual([`GET ${USAGE_URL}`]);
    expect(new Headers(fetcher.calls.at(-1)?.init.headers).get("authorization")).toBe("Bearer km-secret");
  });

  test("maps 401 to authRequired when no refresh material exists", async () => {
    const fetcher = mockFetcher({ [`GET ${USAGE_URL}`]: { status: 401, body: { error: "unauthorized" } } });
    const error = await expectKind(
      () =>
        kimiCodeConnector.fetchUsage({
          request: usageRequest({ credential: oauthCredential({ refresh: null, expiresAtMs: NOW_MS + 3_600_000 }) }),
          fetcher,
          nowMs: NOW_MS,
        }),
      "authRequired",
    );
    expect(error.message).not.toContain(ACCESS);
  });

  test("maps 429 with Retry-After to rateLimited", async () => {
    const fetcher = mockFetcher({
      [`GET ${USAGE_URL}`]: { status: 429, headers: { "retry-after": "30" }, body: { error: "slow_down" } },
    });
    const error = await expectKind(
      () => kimiCodeConnector.fetchUsage({ request: usageRequest(), fetcher, nowMs: NOW_MS }),
      "rateLimited",
    );
    expect(error.retryAfterMs).toBe(30_000);
  });

  test("shows the used-up five-hour limit that Kimi names in a 429 with code 1308", async () => {
    const resetText = "2026-08-19 18:48:46";
    const fetcher = mockFetcher({
      [`GET ${USAGE_URL}`]: {
        status: 429,
        body: {
          code: "1308",
          message: `Usage limit reached for 5 hour. Your limit will reset at ${resetText}`,
        },
      },
    });

    const response = await kimiCodeConnector.fetchUsage({ request: usageRequest(), fetcher, nowMs: NOW_MS });
    expect(response.report.windows).toHaveLength(1);
    expect(response.report.windows[0]).toMatchObject({
      windowSeconds: 18_000,
      resolvedFraction: 1,
      severity: "exhausted",
      resetsAtMs: Date.parse("2026-08-19T18:48:46+08:00"),
    });
    expect(JSON.stringify(response)).not.toContain(ACCESS);
    expect(JSON.stringify(response)).not.toContain("Usage limit reached");
  });

  test.each([
    ["array code", { code: ["1308"], message: "Usage limit reached for 5 hour. Your limit will reset at 2026-08-19 18:48:46" }],
    ["object code", { code: { value: "1308" }, message: "Usage limit reached for 5 hour. Your limit will reset at 2026-08-19 18:48:46" }],
    ["null code", { code: null, message: "Usage limit reached for 5 hour. Your limit will reset at 2026-08-19 18:48:46" }],
    ["wrong message", { code: "1308", message: "Quota exhausted" }],
    ["invalid date", { code: "1308", message: "Usage limit reached for 5 hour. Your limit will reset at 2026-02-31 18:48:46" }],
  ] as const)("keeps malformed Kimi 1308 %s on the generic rate-limit path", async (_label, body) => {
    const fetcher = mockFetcher({
      [`GET ${USAGE_URL}`]: {
        status: 429,
        headers: { "retry-after": "12" },
        body,
      },
    });

    const error = await expectKind(
      () => kimiCodeConnector.fetchUsage({ request: usageRequest(), fetcher, nowMs: NOW_MS }),
      "rateLimited",
    );
    expect(error.retryAfterMs).toBe(12_000);
  });

  test("keeps a non-JSON Kimi 429 on the generic rate-limit path", async () => {
    const fetcher: Fetcher = async () =>
      new Response("not-json", {
        status: 429,
        headers: { "retry-after": "12" },
      });

    const error = await expectKind(
      () => kimiCodeConnector.fetchUsage({ request: usageRequest(), fetcher, nowMs: NOW_MS }),
      "rateLimited",
    );
    expect(error.retryAfterMs).toBe(12_000);
  });

  test("maps a non-JSON body to malformedPayload", async () => {
    const fetcher: Fetcher = async () => new Response("not-json", { status: 200 });
    await expectKind(
      () => kimiCodeConnector.fetchUsage({ request: usageRequest(), fetcher, nowMs: NOW_MS }),
      "malformedPayload",
    );
  });

  test("maps a non-object JSON body to malformedPayload", async () => {
    const fetcher = mockFetcher({ [`GET ${USAGE_URL}`]: { status: 200, body: [1, 2, 3] } });
    await expectKind(
      () => kimiCodeConnector.fetchUsage({ request: usageRequest(), fetcher, nowMs: NOW_MS }),
      "malformedPayload",
    );
  });

  test("has nothing to show for a good answer without a quota", async () => {
    const fetcher = mockFetcher({ [`GET ${USAGE_URL}`]: { status: 200, body: { usage: {}, limits: [] } } });
    await expectKind(
      () => kimiCodeConnector.fetchUsage({ request: usageRequest(), fetcher, nowMs: NOW_MS }),
      "noData",
    );
  });

  test("pre-rotates when expiresAtMs is missing and returns refreshedCredential", async () => {
    const fetcher = mockFetcher({
      [`POST ${TOKEN_URL}`]: { status: 200, body: { access_token: ACCESS_2, refresh_token: REFRESH_2, expires_in: 7200 } },
      [`GET ${USAGE_URL}`]: { status: 200, body: USAGE_PAYLOAD },
    });
    const response = await kimiCodeConnector.fetchUsage({
      request: usageRequest({ credential: oauthCredential({ expiresAtMs: null, identity: { accountId: "user-1" } }) }),
      fetcher,
      nowMs: NOW_MS,
    });

    expect(fetcher.calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `POST ${TOKEN_URL}`,
      `GET ${USAGE_URL}`,
    ]);
    const refreshHeaders = new Headers(fetcher.calls[0]?.init.headers);
    expect(refreshHeaders.get("content-type")).toBe("application/x-www-form-urlencoded");
    expect(refreshHeaders.get("x-msh-platform")).toBe("kimi_cli");
    expect(String(fetcher.calls[0]?.init.body)).toBe(
      new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: REFRESH,
        client_id: CLIENT_ID,
      }).toString(),
    );
    expect(new Headers(fetcher.calls[1]?.init.headers).get("authorization")).toBe(`Bearer ${ACCESS_2}`);

    expect(response.refreshedCredential).toEqual({
      kind: "oauth",
      secret: ACCESS_2,
      oauth: {
        access: ACCESS_2,
        refresh: REFRESH_2,
        // OMP minting rule: now + expires_in - 5-minute skew; opaque new token
        // keeps the previous identity's account id.
        expiresAtMs: NOW_MS + 7_200_000 - OAUTH_EXPIRY_SKEW_MS,
        refreshEndpoint: TOKEN_URL,
        clientId: CLIENT_ID,
        identity: { accountId: "user-1" },
      },
    });
    expect(response.report.windows).toEqual(EXPECTED_WINDOWS);
    expect(JSON.stringify(response)).not.toContain(REFRESH);
    expectNoModelFields(response);
  });

  test("pre-rotates when the token expires within 60s", async () => {
    const fetcher = mockFetcher({
      [`POST ${TOKEN_URL}`]: { status: 200, body: { access_token: ACCESS_2, refresh_token: REFRESH_2, expires_in: 3600 } },
      [`GET ${USAGE_URL}`]: { status: 200, body: USAGE_PAYLOAD },
    });
    const response = await kimiCodeConnector.fetchUsage({
      request: usageRequest({ credential: oauthCredential({ expiresAtMs: NOW_MS + 30_000 }) }),
      fetcher,
      nowMs: NOW_MS,
    });
    expect(fetcher.calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `POST ${TOKEN_URL}`,
      `GET ${USAGE_URL}`,
    ]);
    expect(response.refreshedCredential).toMatchObject({ kind: "oauth", oauth: { access: ACCESS_2 } });
  });

  test("does not rotate a fresh token", async () => {
    const fetcher = mockFetcher({ [`GET ${USAGE_URL}`]: { status: 200, body: USAGE_PAYLOAD } });
    const response = await kimiCodeConnector.fetchUsage({
      request: usageRequest({ credential: oauthCredential({ expiresAtMs: NOW_MS + 600_000 }) }),
      fetcher,
      nowMs: NOW_MS,
    });
    expect(fetcher.calls.map((call) => `${call.method} ${call.url}`)).toEqual([`GET ${USAGE_URL}`]);
    expect(response.refreshedCredential).toBeUndefined();
  });

  test("rotates once and retries once on a mid-flow 401", async () => {
    const calls: RecordedCall[] = [];
    let usageCalls = 0;
    const fetcher: Fetcher = async (url, init) => {
      calls.push({ method: init.method ?? "GET", url, init });
      if (url === TOKEN_URL) {
        return jsonResponse({ access_token: ACCESS_2, expires_in: 3600 }, 200);
      }
      usageCalls += 1;
      return usageCalls === 1 ? jsonResponse({ error: "unauthorized" }, 401) : jsonResponse(USAGE_PAYLOAD, 200);
    };

    const response = await kimiCodeConnector.fetchUsage({ request: usageRequest(), fetcher, nowMs: NOW_MS });

    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `GET ${USAGE_URL}`,
      `POST ${TOKEN_URL}`,
      `GET ${USAGE_URL}`,
    ]);
    expect(new Headers(calls[0]?.init.headers).get("authorization")).toBe(`Bearer ${ACCESS}`);
    expect(new Headers(calls[2]?.init.headers).get("authorization")).toBe(`Bearer ${ACCESS_2}`);
    // No refresh_token in the rotation response: OMP keeps the previous one.
    expect(response.refreshedCredential).toEqual({
      kind: "oauth",
      secret: ACCESS_2,
      oauth: {
        access: ACCESS_2,
        refresh: REFRESH,
        expiresAtMs: NOW_MS + 3_600_000 - OAUTH_EXPIRY_SKEW_MS,
        refreshEndpoint: TOKEN_URL,
        clientId: CLIENT_ID,
      },
    });
    expect(response.report.windows).toEqual(EXPECTED_WINDOWS);
    expectNoModelFields(response);
  });

  test("renewing the login does not give the usage request new time", async () => {
    const fetcher: Fetcher = async (url, init) => {
      if (url === TOKEN_URL) {
        await Bun.sleep(60);
        return Response.json({ access_token: ACCESS_2, expires_in: 3600 });
      }
      const renewed = new Headers(init.headers).get("authorization")?.endsWith(ACCESS_2) === true;
      if (renewed) {
        await new Promise<void>((resolve, reject) => {
          setTimeout(resolve, 100);
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
        });
      }
      return new Response(null, { status: 401 });
    };
    const error = await kimiCodeConnector.fetchUsage({
      request: { ...usageRequest(), deadlineAtMs: NOW_MS + 120 }, fetcher, nowMs: NOW_MS,
    }).then(() => undefined, (caught: unknown) => caught);
    expect(error).toMatchObject({ kind: "timeout", refreshedCredential: { kind: "oauth" } });
  });

  test("still fails authRequired when the retried usage call 401s again", async () => {
    const calls: RecordedCall[] = [];
    let usageCalls = 0;
    const fetcher: Fetcher = async (url, init) => {
      calls.push({ method: init.method ?? "GET", url, init });
      if (url === TOKEN_URL) {
        return jsonResponse({ access_token: ACCESS_2, expires_in: 3600 }, 200);
      }
      usageCalls += 1;
      return jsonResponse({ error: "unauthorized" }, 401);
    };
    const error = await expectKind(
      () => kimiCodeConnector.fetchUsage({ request: usageRequest(), fetcher, nowMs: NOW_MS }),
      "authRequired",
    );
    expect(error.message).not.toContain(ACCESS_2);
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `GET ${USAGE_URL}`,
      `POST ${TOKEN_URL}`,
      `GET ${USAGE_URL}`,
    ]);
    // The rotated bundle rides the error envelope so the caller persists it
    // before surfacing the failure — Kimi rotation burns the old refresh token.
    expect(error.refreshedCredential).toEqual({
      kind: "oauth",
      secret: ACCESS_2,
      oauth: {
        access: ACCESS_2,
        refresh: REFRESH,
        expiresAtMs: NOW_MS + 3_600_000 - OAUTH_EXPIRY_SKEW_MS,
        refreshEndpoint: TOKEN_URL,
        clientId: CLIENT_ID,
      },
    });
  });

  test("keeps the pre-rotated credential on the error envelope when the usage call fails afterwards", async () => {
    const fetcher = mockFetcher({
      [`POST ${TOKEN_URL}`]: { status: 200, body: { access_token: ACCESS_2, refresh_token: REFRESH_2, expires_in: 7200 } },
      [`GET ${USAGE_URL}`]: { status: 429, headers: { "retry-after": "13" }, body: { error: "slow down" } },
    });
    const error = await expectKind(
      () =>
        kimiCodeConnector.fetchUsage({
          request: usageRequest({ credential: oauthCredential({ expiresAtMs: null }) }),
          fetcher,
          nowMs: NOW_MS,
        }),
      "rateLimited",
    );
    expect(error.retryAfterMs).toBe(13_000);
    expect(error.refreshedCredential).toEqual({
      kind: "oauth",
      secret: ACCESS_2,
      oauth: {
        access: ACCESS_2,
        refresh: REFRESH_2,
        expiresAtMs: NOW_MS + 7_200_000 - OAUTH_EXPIRY_SKEW_MS,
        refreshEndpoint: TOKEN_URL,
        clientId: CLIENT_ID,
      },
    });
    expect(error.message).not.toContain(ACCESS_2);
    expect(error.message).not.toContain(REFRESH_2);
  });

  test("propagates a failing rotation as authRequired without secret material", async () => {
    const fetcher = mockFetcher({
      [`GET ${USAGE_URL}`]: { status: 401, body: { error: "unauthorized" } },
      [`POST ${TOKEN_URL}`]: { status: 401, body: { error: "invalid_grant" } },
    });
    const error = await expectKind(
      () => kimiCodeConnector.fetchUsage({ request: usageRequest(), fetcher, nowMs: NOW_MS }),
      "authRequired",
    );
    expect(error.message).toContain("Kimi token refresh");
    expect(error.message).not.toContain(ACCESS);
    expect(error.message).not.toContain(REFRESH);
  });

  test("rejects a rotation response without an access token", async () => {
    const fetcher = mockFetcher({
      [`POST ${TOKEN_URL}`]: { status: 200, body: { refresh_token: REFRESH_2, expires_in: 3600 } },
    });
    await expectKind(
      () =>
        kimiCodeConnector.fetchUsage({
          request: usageRequest({ credential: oauthCredential({ expiresAtMs: null }) }),
          fetcher,
          nowMs: NOW_MS,
        }),
      "authRequired",
    );
    expect(fetcher.calls.map((call) => `${call.method} ${call.url}`)).toEqual([`POST ${TOKEN_URL}`]);
  });
});

describe("kimiCodeAuth", () => {
  test("offers device and API-key methods", () => {
    expect(kimiCodeAuth.providerId).toBe("kimi-code");
    expect(kimiCodeAuth.methods).toEqual(["device", "apiKey"]);
  });

  test.each([{}, { usage: {}, limits: [] }])("a good API key without a plan %j can be registered", async (body) => {
    const fetcher = mockFetcher({ [`GET ${USAGE_URL}`]: { status: 200, body } });
    const result = await loginKimiCode("apiKey", { apiKey: "invented-key" }, { onEvent: () => {} }, new AbortController().signal, { fetcher });
    expect(result.credential).toEqual({ kind: "apiKey", secret: "invented-key" });
  });

  test("API-key login validates against the real usage route", async () => {
    const fetcher = mockFetcher({
      [`GET ${USAGE_URL}`]: { status: 200, body: USAGE_PAYLOAD },
    });
    const result = await loginKimiCode(
      "apiKey",
      { apiKey: "kimi-api-key" },
      { onEvent: () => {} },
      new AbortController().signal,
      { fetcher },
    );
    expect(result).toEqual({
      credential: { kind: "apiKey", secret: "kimi-api-key" },
      accountLabel: "Kimi Code API key",
    });
    expect(fetcher.calls.map((call) => `${call.method} ${call.url}`)).toEqual([`GET ${USAGE_URL}`]);
    expect(new Headers(fetcher.calls[0]?.init.headers).get("authorization")).toBe("Bearer kimi-api-key");
  });

  test("device login stores access/refresh/expiry and the JWT account id", async () => {
    const accessToken = makeAccessToken({ user_id: "user-789" });
    const fetcher = mockFetcher({
      [`POST ${DEVICE_AUTHORIZATION_URL}`]: {
        status: 200,
        body: {
          device_code: "dc_kimi_unit",
          user_code: "WDJB-MJHT",
          verification_uri: "https://auth.kimi.com/device",
          verification_uri_complete: "https://auth.kimi.com/device?user_code=WDJB-MJHT",
          expires_in: 900,
          interval: 5,
        },
      },
      [`POST ${TOKEN_URL}`]: {
        status: 200,
        body: { access_token: accessToken, refresh_token: "kimi-refresh-login-1", expires_in: 86400, token_type: "bearer" },
      },
    });

    const events: AuthEvent[] = [];
    const request = buildLoginRequest({ providerId: "kimi-code", method: "device", inputs: {} });
    const result = await loginKimiCode(
      request.method,
      request.inputs ?? {},
      { onEvent: (event) => events.push(event) },
      new AbortController().signal,
      { fetcher, now: () => NOW_MS },
    );

    expect(result).toEqual({
      credential: {
        kind: "oauth",
        secret: accessToken,
        oauth: {
          access: accessToken,
          refresh: "kimi-refresh-login-1",
          expiresAtMs: NOW_MS + 86_400_000 - OAUTH_EXPIRY_SKEW_MS,
          refreshEndpoint: TOKEN_URL,
          clientId: CLIENT_ID,
          identity: { accountId: "user-789" },
        },
      },
      accountLabel: "user-789",
    });

    expect(events).toEqual([
      { type: "openUrl", url: "https://auth.kimi.com/device?user_code=WDJB-MJHT" },
      { type: "code", code: "WDJB-MJHT", verificationUrl: "https://auth.kimi.com/device" },
      { type: "waiting", detail: "Waiting for device authorization...", step: "deviceAuthorization" },
    ]);

    expect(fetcher.calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `POST ${DEVICE_AUTHORIZATION_URL}`,
      `POST ${TOKEN_URL}`,
    ]);
    const deviceHeaders = new Headers(fetcher.calls[0]?.init.headers);
    expect(deviceHeaders.get("content-type")).toBe("application/x-www-form-urlencoded");
    expect(deviceHeaders.get("user-agent")).toBe(`KimiCLI/${pin.version}`);
    expect(deviceHeaders.get("x-msh-platform")).toBe("kimi_cli");
    expect(deviceHeaders.get("x-msh-device-id")).toMatch(/^[0-9a-f]{32}$/);
    expect(String(fetcher.calls[0]?.init.body)).toBe(new URLSearchParams({ client_id: CLIENT_ID }).toString());
    expect(String(fetcher.calls[1]?.init.body)).toBe(
      new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        client_id: CLIENT_ID,
        device_code: "dc_kimi_unit",
      }).toString(),
    );
  });

  test("device login polls at the advertised interval after authorization_pending", async () => {
    const accessToken = "kimi-opaque-access-unit";
    const sleepCalls: number[] = [];
    let tokenPolls = 0;
    const fetcher: Fetcher = async (url, init) => {
      if (url === DEVICE_AUTHORIZATION_URL) {
        return jsonResponse(
          {
            device_code: "dc_kimi_unit",
            user_code: "WDJB-MJHT",
            verification_uri: "https://auth.kimi.com/device",
            interval: 5,
            expires_in: 900,
          },
          200,
          { "content-type": "application/x-www-form-urlencoded" },
        );
      }
      expect(init.method).toBe("POST");
      tokenPolls += 1;
      // RFC 8628 §3.5: pending/slow_down are 400-class responses carrying an
      // error code; success arrives as 200 with access_token.
      return tokenPolls === 1
        ? jsonResponse({ error: "authorization_pending" }, 400)
        : jsonResponse({ access_token: accessToken, refresh_token: "kimi-refresh-login-2", expires_in: 3600 }, 200);
    };

    const result = await loginKimiCode(
      "device",
      {},
      { onEvent: () => {} },
      new AbortController().signal,
      {
        fetcher,
        now: () => NOW_MS,
        sleep: async (ms) => {
          sleepCalls.push(ms);
        },
      },
    );

    expect(sleepCalls).toEqual([5000]);
    expect(result.credential).toEqual({
      kind: "oauth",
      secret: accessToken,
      oauth: {
        access: accessToken,
        refresh: "kimi-refresh-login-2",
        expiresAtMs: NOW_MS + 3_600_000 - OAUTH_EXPIRY_SKEW_MS,
        refreshEndpoint: TOKEN_URL,
        clientId: CLIENT_ID,
      },
    });
    expect(result.accountLabel).toBeUndefined();
  });

  test("maps a denied authorization to authRequired", async () => {
    const fetcher = mockFetcher({
      [`POST ${DEVICE_AUTHORIZATION_URL}`]: {
        status: 200,
        body: {
          device_code: "dc_kimi_unit",
          user_code: "WDJB-MJHT",
          verification_uri: "https://auth.kimi.com/device",
          interval: 5,
          expires_in: 900,
        },
      },
      [`POST ${TOKEN_URL}`]: { status: 400, body: { error: "access_denied" } },
    });
    const error = await expectKind(
      () => loginKimiCode("device", {}, { onEvent: () => {} }, new AbortController().signal, { fetcher }),
      "authRequired",
    );
    expect(error.message).toContain("access_denied");
  });

  test("maps a malformed device authorization response to authRequired", async () => {
    const fetcher = mockFetcher({
      [`POST ${DEVICE_AUTHORIZATION_URL}`]: { status: 200, body: { device_code: "dc_kimi_unit", user_code: "WDJB-MJHT" } },
    });
    await expectKind(
      () => loginKimiCode("device", {}, { onEvent: () => {} }, new AbortController().signal, { fetcher }),
      "authRequired",
    );
  });

  test("maps a pre-aborted signal to a cancelled timeout without upstream calls", async () => {
    const fetcher = mockFetcher({});
    const controller = new AbortController();
    controller.abort();
    const error = await expectKind(
      () => loginKimiCode("device", {}, { onEvent: () => {} }, controller.signal, { fetcher }),
      "timeout",
    );
    expect(error.message).toContain("cancelled");
    expect(fetcher.calls).toHaveLength(0);
  });

  test("rejects an unsupported login method", async () => {
    await expectKind(
      () => kimiCodeAuth.login("browser", {}, { onEvent: () => {} }, new AbortController().signal),
      "invalidRequest",
    );
  });
});

describe("Kimi amount wire conformance", () => {
  test("never says that nothing is left when it cannot read what is left", async () => {
    const fetcher = mockFetcher({ [`GET ${USAGE_URL}`]: { status: 200, body: { usage: { limit: 100, used: 20 }, limits: [{ detail: { remaining: "abc" } }, { detail: { remaining: null } }] } } });
    const response = await kimiCodeConnector.fetchUsage({ request: usageRequest(), nowMs: NOW_MS, fetcher });
    expect(response.report.windows.map(({ used, remaining }) => [used, remaining])).toEqual([[20, 80]]);
  });

  test("shows a quota that names only what is left", async () => {
    const good = { window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" }, detail: { limit: "100", remaining: "40" } };
    const fetcher = mockFetcher({ [`GET ${USAGE_URL}`]: { status: 200, body: { usage: { remaining: 17 }, limits: [good, { detail: { remaining: 3 } }] } } });
    const response = await kimiCodeConnector.fetchUsage({ request: usageRequest(), nowMs: NOW_MS, fetcher });
    expect(response.report.windows.map(({ used, limit, remaining }) => ({ used, limit, remaining }))).toEqual([
      { used: undefined, limit: undefined, remaining: 17 },
      { used: 60, limit: 100, remaining: 40 },
      { used: undefined, limit: undefined, remaining: 3 },
    ]);
  });
  test("retains over-cap amounts with their exact ratio", async () => {
    const response = await kimiCodeConnector.fetchUsage({ request: usageRequest(), nowMs: NOW_MS, fetcher: mockFetcher({ [`GET ${USAGE_URL}`]: { status: 200, body: { usage: { used: 120, limit: 100 } } } }) });
    expect(response.report.windows[0]).toMatchObject({ used: 120, limit: 100, resolvedFraction: 1.2, severity: "exhausted" });
  });
  test.each([
    [{ used: -1, limit: 100 }, { id: "kimi-code:0", windowSeconds: 604_800, unit: "unknown", severity: "unknown", used: -1, limit: 100 }],
    [{ used: 0, limit: 0 }, { id: "kimi-code:0", windowSeconds: 604_800, unit: "unknown", severity: "unknown", used: 0, limit: 0 }],
    [{ remaining: 101, limit: 100 }, { id: "kimi-code:0", windowSeconds: 604_800, unit: "unknown", severity: "unknown", used: -1, limit: 100 }],
  ] as const)("emits impossible amounts %j without an impossible remaining for the app to refuse", async (usage, expected) => {
    const response = await kimiCodeConnector.fetchUsage({ request: usageRequest(), nowMs: NOW_MS, fetcher: mockFetcher({ [`GET ${USAGE_URL}`]: { status: 200, body: { usage } } }) });
    expect(response.report.windows).toEqual([expected]);
  });
});

describe("kimi reader after the switch to the upstream copy", () => {
  const usageReset = "2026-07-21T07:43:35.355947Z";
  const detailReset = "2026-07-18T05:43:35.355947Z";
  const USAGE_CORE = { usage: { limit: "100", used: "28", remaining: "72" }, limits: [] };

  test("upstream answer 1: maps the aggregate quota to the weekly limit and the 5h detail reset", async () => {
    const fetcher = mockFetcher({
      [`GET ${USAGE_URL}`]: {
        status: 200,
        body: {
          usage: { limit: "100", used: "28", remaining: "72", resetTime: usageReset },
          limits: [
            {
              window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
              detail: { limit: "100", remaining: "100", resetTime: detailReset },
            },
          ],
        },
      },
    });
    const response = await kimiCodeConnector.fetchUsage({ request: usageRequest(), fetcher, nowMs: NOW_MS });

    expect(fetcher.calls.map((call) => `${call.method} ${call.url}`)).toEqual([`GET ${USAGE_URL}`]);
    expect(response.report).toEqual({
      productKind: "quota",
      sourceKind: "firstPartyApi",
      fetchedAtMs: NOW_MS,
      connectorVersion: "kimi-code-1",
      windows: [
        {
          id: "kimi-code:0",
          windowSeconds: 604_800,
          unit: "unknown",
          resolvedFraction: 0.28,
          severity: "ok",
          used: 28,
          limit: 100,
          remaining: 72,
          resetsAtMs: Date.parse(usageReset),
        },
        {
          id: "kimi-code:1",
          windowSeconds: 18_000,
          unit: "unknown",
          resolvedFraction: 0,
          severity: "ok",
          used: 0,
          limit: 100,
          remaining: 100,
          resetsAtMs: Date.parse(detailReset),
        },
      ],
    });
  });

  test("upstream answer 2: keeps an explicit window resetTime authoritative over the detail reset", async () => {
    const windowReset = "2026-07-18T06:00:00.000Z";
    const fetcher = mockFetcher({
      [`GET ${USAGE_URL}`]: {
        status: 200,
        body: {
          limits: [
            {
              window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE", resetTime: windowReset },
              detail: { limit: "100", remaining: "40", resetTime: detailReset },
            },
          ],
        },
      },
    });
    const response = await kimiCodeConnector.fetchUsage({ request: usageRequest(), fetcher, nowMs: NOW_MS });

    expect(response.report.windows).toEqual([
      {
        id: "kimi-code:0",
        windowSeconds: 18_000,
        unit: "unknown",
        resolvedFraction: 0.6,
        severity: "ok",
        used: 60,
        limit: 100,
        remaining: 40,
        resetsAtMs: Date.parse(windowReset),
      },
    ]);
  });

  test("upstream answer 3: labels whole-day and 90-minute windows as 7d and 90m limits", async () => {
    const detail = { limit: "100", remaining: "50" };
    const fetcher = mockFetcher({
      [`GET ${USAGE_URL}`]: {
        status: 200,
        body: {
          limits: [
            { window: { duration: 7, timeUnit: "TIME_UNIT_DAY" }, detail },
            { window: { duration: 90, timeUnit: "TIME_UNIT_MINUTE" }, detail },
          ],
        },
      },
    });
    const response = await kimiCodeConnector.fetchUsage({ request: usageRequest(), fetcher, nowMs: NOW_MS });

    expect(response.report.windows).toEqual([
      {
        id: "kimi-code:0",
        windowSeconds: 604_800,
        unit: "unknown",
        resolvedFraction: 0.5,
        severity: "ok",
        used: 50,
        limit: 100,
        remaining: 50,
      },
      {
        id: "kimi-code:1",
        windowSeconds: 5_400,
        unit: "unknown",
        resolvedFraction: 0.5,
        severity: "ok",
        used: 50,
        limit: 100,
        remaining: 50,
      },
    ]);
  });

  test("upstream answer 4: keeps provider, connector, request and account refs even when the credential carries an account id", async () => {
    const fetcher = mockFetcher({ [`GET ${USAGE_URL}`]: { status: 200, body: USAGE_CORE } });
    const request = usageRequest({
      accountRef: "kimi-account-ref-42",
      credential: oauthCredential({ identity: { accountId: "kimi-user-42" } }),
    });
    const response = await kimiCodeConnector.fetchUsage({ request, fetcher, nowMs: NOW_MS });

    expect(response.requestId).toBe(request.requestId);
    expect(response.providerId).toBe("kimi-code");
    expect(response.connectorId).toBe(request.connectorId);
    expect(response.accountRef).toBe("kimi-account-ref-42");
    expect(Object.keys(response.report).sort()).toEqual(["connectorVersion", "fetchedAtMs", "productKind", "sourceKind", "windows"]);
    expect(response.report.windows).toEqual([
      {
        id: "kimi-code:0",
        windowSeconds: 604_800,
        unit: "unknown",
        resolvedFraction: 0.28,
        severity: "ok",
        used: 28,
        limit: 100,
        remaining: 72,
      },
    ]);
    expect(JSON.stringify(response)).not.toContain(ACCESS);
    expectNoModelFields(response);
  });

  test("upstream answer 5: adds totalQuota with its reset and ignores an empty one", async () => {
    const reset = "2026-08-20T00:00:00.000Z";
    const totalFetcher = mockFetcher({
      [`GET ${USAGE_URL}`]: {
        status: 200,
        body: {
          usage: { limit: "100", used: "28", remaining: "72" },
          totalQuota: {
            limit: "500",
            used: "100",
            remaining: "400",
            window: { duration: 30, timeUnit: "TIME_UNIT_DAY", resetTime: reset },
          },
        },
      },
    });
    const total = await kimiCodeConnector.fetchUsage({ request: usageRequest(), fetcher: totalFetcher, nowMs: NOW_MS });
    expect(total.report.windows).toEqual([
      {
        id: "kimi-code:0",
        windowSeconds: 604_800,
        unit: "unknown",
        resolvedFraction: 0.28,
        severity: "ok",
        used: 28,
        limit: 100,
        remaining: 72,
      },
      {
        id: "kimi-code:1",
        label: "Total",
        windowSeconds: 2_592_000,
        unit: "unknown",
        resolvedFraction: 0.2,
        severity: "ok",
        used: 100,
        limit: 500,
        remaining: 400,
        resetsAtMs: Date.parse(reset),
      },
    ]);

    const emptyFetcher = mockFetcher({
      [`GET ${USAGE_URL}`]: {
        status: 200,
        body: { usage: { limit: "100", remaining: "100" }, totalQuota: {} },
      },
    });
    const empty = await kimiCodeConnector.fetchUsage({ request: usageRequest(), fetcher: emptyFetcher, nowMs: NOW_MS });
    expect(empty.report.windows).toEqual([
      {
        id: "kimi-code:0",
        windowSeconds: 604_800,
        unit: "unknown",
        resolvedFraction: 0,
        severity: "ok",
        used: 0,
        limit: 100,
        remaining: 100,
      },
    ]);
  });

  test("upstream answer 6: surfaces monthly aggregates without duplicating the 5h limit", async () => {
    const monthlyReset = "2026-10-22T00:00:00Z";
    const fetcher = mockFetcher({
      [`GET ${USAGE_URL}`]: {
        status: 200,
        body: {
          limits: [
            {
              window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
              detail: { limit: "100", used: "100", resetTime: "2026-09-22T12:22:15.593402Z" },
            },
          ],
          usages: {
            limit_5h: { used_ratio: 0, reset_time: "2026-09-22T12:22:15Z" },
            limit_month_total: { used_ratio: 0.0795, reset_time: monthlyReset },
            limit_month_code: { used_ratio: 0, reset_time: monthlyReset },
          },
        },
      },
    });
    const response = await kimiCodeConnector.fetchUsage({ request: usageRequest(), fetcher, nowMs: NOW_MS });

    expect(response.report.windows).toEqual([
      {
        id: "kimi-code:0",
        windowSeconds: 18_000,
        unit: "unknown",
        resolvedFraction: 1,
        severity: "exhausted",
        used: 100,
        limit: 100,
        remaining: 0,
        resetsAtMs: Date.parse("2026-09-22T12:22:15.593402Z"),
      },
      {
        id: "kimi-code:1",
        label: "total",
        windowSeconds: 2_592_000,
        unit: "percent",
        resolvedFraction: 0.0795,
        severity: "ok",
        used: 0.0795 * 100,
        limit: 100,
        remaining: (1 - 0.0795) * 100,
        resetsAtMs: Date.parse(monthlyReset),
      },
      {
        id: "kimi-code:2",
        label: "code",
        windowSeconds: 2_592_000,
        unit: "percent",
        resolvedFraction: 0,
        severity: "ok",
        used: 0,
        limit: 100,
        remaining: 100,
        resetsAtMs: Date.parse(monthlyReset),
      },
    ]);
  });

  test("a weekly quota that never moves is left out when the account is metered by the month", async () => {
    const week = { limit: "100", remaining: "100", resetTime: "2026-12-31T16:49:53.194094Z" };
    const usages = { limit_month_total: { used_ratio: 0.0173, reset_time: "2027-01-16T16:53:45Z" } };
    const visibleName = (window: UsageWindow): string => {
      const seconds = window.windowSeconds;
      if (seconds === undefined) return window.label ?? "";
      const period = seconds === 2_592_000 ? "월간"
        : seconds % 86_400 === 0 ? `${seconds / 86_400}일`
        : seconds % 3_600 === 0 ? `${seconds / 3_600}시간`
        : `${seconds}초`;
      return window.label === undefined ? period : `${period} · ${window.label}`;
    };
    const names = async (body: unknown) => {
      const fetcher = mockFetcher({ [`GET ${USAGE_URL}`]: { status: 200, body } });
      const response = await kimiCodeConnector.fetchUsage({ request: usageRequest(), fetcher, nowMs: NOW_MS });
      return response.report.windows.map(visibleName);
    };
    expect(await names({ usage: week, usages })).toEqual(["월간 · total"]);
    expect(await names({ usage: { ...week, used: "3", remaining: "97" }, usages })).toEqual(["7일", "월간 · total"]);
    expect(await names({ usage: week })).toEqual(["7일"]);
  });

  test("upstream answer 7: an empty answer is malformedPayload, a garbled or null usage is noData, and a lone remaining is kept", async () => {
    const emptyFetcher = mockFetcher({ [`GET ${USAGE_URL}`]: { status: 200, body: {} } });
    await expectKind(
      () => kimiCodeConnector.fetchUsage({ request: usageRequest(), fetcher: emptyFetcher, nowMs: NOW_MS }),
      "malformedPayload",
    );
    for (const usage of ["garbled", null]) {
      const fetcher = mockFetcher({ [`GET ${USAGE_URL}`]: { status: 200, body: { usage } } });
      await expectKind(() => kimiCodeConnector.fetchUsage({ request: usageRequest(), fetcher, nowMs: NOW_MS }), "noData");
    }
    const leftFetcher = mockFetcher({ [`GET ${USAGE_URL}`]: { status: 200, body: { usage: { limit: null, used: null, remaining: 17 } } } });
    const { report } = await kimiCodeConnector.fetchUsage({ request: usageRequest(), fetcher: leftFetcher, nowMs: NOW_MS });
    expect(report.windows.map(({ remaining }) => remaining)).toEqual([17]);
  });

  test("upstream answer 8: sends API-key and OAuth bearers to the mainland endpoint with upstream headers", async () => {
    const cases: readonly (readonly [BridgeCredential, string])[] = [
      [{ kind: "apiKey", secret: "kimi-api-key" }, "kimi-api-key"],
      [{ kind: "oauth", secret: "kimi-oauth-token", oauth: { access: "kimi-oauth-token" } }, "kimi-oauth-token"],
    ];
    for (const [credential, bearer] of cases) {
      const fetcher = mockFetcher({ [`GET ${USAGE_URL}`]: { status: 200, body: USAGE_CORE } });
      const response = await kimiCodeConnector.fetchUsage({
        request: usageRequest({ credential }),
        fetcher,
        nowMs: NOW_MS,
      });
      expect(fetcher.calls.map((call) => `${call.method} ${call.url}`)).toEqual([`GET ${USAGE_URL}`]);
      const headers = new Headers(fetcher.calls[0]?.init.headers);
      expect(headers.get("authorization")).toBe(`Bearer ${bearer}`);
      expect(headers.get("user-agent")).toBe(`KimiCLI/${pin.version}`);
      expect(headers.get("x-msh-platform")).toBe("kimi_cli");
      expect(headers.get("x-msh-version")).toBe(pin.version);
      expect(headers.get("x-msh-device-id")).toMatch(/^[0-9a-f]{32}$/);
      expect(headers.get("x-msh-device-model")).toMatch(/\S/);
      expect(headers.get("x-msh-device-name")).toMatch(/\S/);
      expect(headers.get("x-msh-os-version")).toMatch(/\S/);
      expect(fetcher.calls[0]?.init.body).toBeUndefined();
      expect(response.providerId).toBe("kimi-code");
      expect(response.report.windows).toEqual([
        {
          id: "kimi-code:0",
          windowSeconds: 604_800,
          unit: "unknown",
          resolvedFraction: 0.28,
          severity: "ok",
          used: 28,
          limit: 100,
          remaining: 72,
        },
      ]);
    }
  });

  test("upstream answer 9: ignores the KIMI_CODE_BASE_URL override to keep the allowed host", async () => {
    const previous = process.env["KIMI_CODE_BASE_URL"];
    process.env["KIMI_CODE_BASE_URL"] = "https://override.example/coding/v1/";
    try {
      const fetcher = mockFetcher({ [`GET ${USAGE_URL}`]: { status: 200, body: USAGE_CORE } });
      const response = await kimiCodeConnector.fetchUsage({
        request: usageRequest({ credential: { kind: "apiKey", secret: "kimi-api-key" } }),
        fetcher,
        nowMs: NOW_MS,
      });
      expect(response.status).toBe("ok");
      expect(fetcher.calls.map((call) => `${call.method} ${call.url}`)).toEqual([`GET ${USAGE_URL}`]);
      expect(new Headers(fetcher.calls[0]?.init.headers).get("authorization")).toBe("Bearer kimi-api-key");
    } finally {
      if (previous === undefined) delete process.env["KIMI_CODE_BASE_URL"];
      else process.env["KIMI_CODE_BASE_URL"] = previous;
    }
  });

  test("upstream answer 10: rejects blank tokens without a call, and lets the service judge an expired one", async () => {
    const fetcher = mockFetcher({});
    await expectKind(
      () => kimiCodeConnector.fetchUsage({ request: usageRequest({ credential: { kind: "apiKey", secret: "" } }), fetcher, nowMs: NOW_MS }),
      "authRequired",
    );
    await expectKind(
      () =>
        kimiCodeConnector.fetchUsage({
          request: usageRequest({ credential: { kind: "oauth", secret: "", oauth: { access: "" } } }),
          fetcher,
          nowMs: NOW_MS,
        }),
      "authRequired",
    );
    const expired: BridgeCredential = {
      kind: "oauth",
      secret: "expired-token",
      oauth: { access: "expired-token", expiresAtMs: NOW_MS - 1 },
    };
    expect(fetcher.calls).toHaveLength(0);
    const service = mockFetcher({ [`GET ${USAGE_URL}`]: { status: 200, body: USAGE_CORE } });
    const { report } = await kimiCodeConnector.fetchUsage({ request: usageRequest({ credential: expired }), fetcher: service, nowMs: NOW_MS });
    expect(report.windows.length).toBeGreaterThan(0);
  });

  test("keeps protocol severity bands through the upstream reader", async () => {
    for (const [used, severity] of [[81, "warning"], [96, "critical"]] as const) {
      const fetcher = mockFetcher({
        [`GET ${USAGE_URL}`]: { status: 200, body: { usage: { used, limit: 100 } } },
      });
      const response = await kimiCodeConnector.fetchUsage({ request: usageRequest(), fetcher, nowMs: NOW_MS });
      expect(response.report.windows[0]).toMatchObject({ resolvedFraction: used / 100, severity });
    }
  });

  test("emits a zero-limit row without a fraction, alone and beside a healthy sibling", async () => {
    const fetcher = mockFetcher({
      [`GET ${USAGE_URL}`]: {
        status: 200,
        body: {
          usage: { used: 5, limit: 0 },
          limits: [
            {
              window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
              detail: { used: 1, limit: 2 },
            },
          ],
        },
      },
    });
    const response = await kimiCodeConnector.fetchUsage({ request: usageRequest(), fetcher, nowMs: NOW_MS });
    expect(response.report.windows).toEqual([
      {
        id: "kimi-code:0",
        windowSeconds: 604_800,
        unit: "unknown",
        severity: "unknown",
        used: 5,
        limit: 0,
      },
      {
        id: "kimi-code:1",
        windowSeconds: 18_000,
        unit: "unknown",
        resolvedFraction: 0.5,
        severity: "ok",
        used: 1,
        limit: 2,
        remaining: 1,
      },
    ]);

    const unreadableFetcher = mockFetcher({
      [`GET ${USAGE_URL}`]: { status: 200, body: { usage: { used: 5, limit: 0 } } },
    });
    const unreadable = await kimiCodeConnector.fetchUsage({ request: usageRequest(), fetcher: unreadableFetcher, nowMs: NOW_MS });
    expect(unreadable.report.windows).toEqual([
      {
        id: "kimi-code:0",
        windowSeconds: 604_800,
        unit: "unknown",
        severity: "unknown",
        used: 5,
        limit: 0,
      },
    ]);
  });

  test("keeps typed errors when the upstream reader turns failures into null", async () => {
    const forbiddenFetcher = mockFetcher({
      [`GET ${USAGE_URL}`]: { status: 403, body: { error: "forbidden" } },
    });
    await expectKind(
      () => kimiCodeConnector.fetchUsage({ request: usageRequest(), fetcher: forbiddenFetcher, nowMs: NOW_MS }),
      "permissionDenied",
    );
    const failingFetcher = mockFetcher({
      [`GET ${USAGE_URL}`]: { status: 500, body: { error: "boom" } },
    });
    await expectKind(
      () => kimiCodeConnector.fetchUsage({ request: usageRequest(), fetcher: failingFetcher, nowMs: NOW_MS }),
      "upstreamError",
    );
    const timeoutFetcher: Fetcher = async () => {
      const error = new Error("timed out");
      error.name = "TimeoutError";
      throw error;
    };
    await expectKind(
      () => kimiCodeConnector.fetchUsage({ request: usageRequest(), fetcher: timeoutFetcher, nowMs: NOW_MS }),
      "timeout",
    );
    const secretFailureFetcher: Fetcher = async () => {
      throw new Error(`network failure carrying ${ACCESS}`);
    };
    const error = await expectKind(
      () => kimiCodeConnector.fetchUsage({ request: usageRequest(), fetcher: secretFailureFetcher, nowMs: NOW_MS }),
      "transport",
    );
    expect(error.message).not.toContain(ACCESS);
  });
});

