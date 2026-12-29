/**
 * Post-switch conformance tests for Alibaba Token Plan, covering the
 * international, China, refusal, monthly, session, 403, deadline and partial
 * limit answers through the public connector entry.
 *
 * Expectations describe the wire result once the usage reader is the
 * unchanged upstream copy behind the shared adapter. No upstream module is
 * imported here.
 */
import { describe, expect, test } from "bun:test";
import { alibabaTokenPlanConnector } from "../src/providers/alibaba-token-plan";
import { BridgeError } from "../src/protocol";
import type { BridgeRequest } from "../src/protocol";
import type { Fetcher } from "../src/connectors/provider-http";
import { buildUsageRequest, expectNoModelFields } from "./helpers";

const NOW_MS = 1787011200500;
const PROVIDER = "alibaba-token-plan";
const CONNECTOR_VERSION = "alibaba-token-plan-1";
const USAGE_API = "zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/usage";
const CN_BASE_URL = "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1";
const TOKEN = "sk-sp-test";
const ACCOUNT_REF = "00000000-0000-4000-8000-0000000000b1";

const INTL_SESSION_URL = "https://home.qwencloud.com/tool/user/info.json";
const CN_SESSION_URL = "https://bailian.console.aliyun.com/cn-beijing?tab=plan";
const INTL_REFERER = "https://home.qwencloud.com/billing/subscription/token-plan-individual";
const CN_REFERER = "https://bailian.console.aliyun.com/cn-beijing?tab=plan";
const CHROME_MAC_UA =
  /^Mozilla\/5\.0 \(Macintosh; Intel Mac OS X 10_15_7\) AppleWebKit\/537\.36 \(KHTML, like Gecko\) Chrome\/\d+\.0\.0\.0 Safari\/537\.36$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const LONG_COOKIE = `session_id=test; login_aliyunid_csrf=csrf-token; locale=en-US; tfstk=${"a".repeat(1200)}`;

const INTL_CORNERSTONE = {
  domain: "home.qwencloud.com",
  consoleSite: "QWENCLOUD",
  console: "ONE_CONSOLE",
  xsp_lang: "en-US",
  protocol: "V2",
  productCode: "p_efm",
};

function quota(data: Record<string, number>) {
  return { DataV2: { data: { data } } };
}

function credential(cookie: string, china: boolean, token = TOKEN): string {
  return JSON.stringify({ token, cookie, ...(china ? { baseUrl: CN_BASE_URL } : {}) });
}

function usageRequest(secret: string, deadlineAtMs?: number): BridgeRequest {
  return buildUsageRequest({
    providerId: PROVIDER,
    connectorId: PROVIDER,
    accountRef: ACCOUNT_REF,
    credential: { kind: "apiKey", secret },
    ...(deadlineAtMs === undefined ? {} : { deadlineAtMs }),
  });
}

type Call = {
  readonly method: string;
  readonly url: string;
  readonly headers: Headers;
  readonly init: RequestInit;
};

type Answer = Response | ((call: Call) => Response | Promise<Response>);

function recordingFetcher(answers: readonly Answer[]): { fetcher: Fetcher; calls: Call[] } {
  const calls: Call[] = [];
  const fetcher: Fetcher = async (url, init) => {
    const call: Call = { method: init.method ?? "GET", url, headers: new Headers(init.headers), init };
    calls.push(call);
    const answer = answers[calls.length - 1];
    if (answer === undefined) {
      throw new Error(`unexpected request ${call.method} ${url}`);
    }
    return typeof answer === "function" ? await answer(call) : answer;
  };
  return { fetcher, calls };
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
  throw new Error("expected BridgeError but the call succeeded");
}

const internationalSession = () =>
  Response.json({ code: "200", data: { secToken: "sec-token", accountId: "account-1" } });
const chinaSession = () =>
  new Response('<script>window.ALIYUN_CONSOLE_CONFIG = { SEC_TOKEN: "cn-sec-token" };</script>');

describe("alibaba-token-plan upstream answer conformance", () => {
  test("uses the session cookie with the international quota gateway and reports 5h and 7d", async () => {
    const reply = Response.json({
      data: quota({
        per1WeekPercentage: 0.5,
        per1WeekResetTime: 1_800_100_000_000,
        per5HourPercentage: 0.25,
        per5HourResetTime: 1_800_000_000_000,
      }),
    });
    const { fetcher, calls } = recordingFetcher([internationalSession(), reply]);
    const request = usageRequest(credential(LONG_COOKIE, false));
    const response = await alibabaTokenPlanConnector.fetchUsage({ request, fetcher, nowMs: NOW_MS });

    expect(calls).toHaveLength(2);
    const [session, query] = calls as [Call, Call];
    expect(session.method).toBe("GET");
    expect(session.url).toBe(INTL_SESSION_URL);
    expect(query.method).toBe("POST");
    const url = new URL(query.url);
    expect(url.origin + url.pathname).toBe("https://cs-data.qwencloud.com/data/api.json");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      product: "sfm_bailian",
      action: "IntlBroadScopeAspnGateway",
      api: USAGE_API,
    });
    for (const call of calls) {
      expect(call.headers.get("cookie")).toBe(LONG_COOKIE);
      expect(call.init.redirect).toBe("manual");
      expect(call.headers.get("authorization")).toBeNull();
      expect(call.headers.get("user-agent")).toMatch(CHROME_MAC_UA);
      expect(call.init.signal).toBeInstanceOf(AbortSignal);
    }
    expect(session.headers.get("accept")).toBe("application/json, text/plain, */*");
    expect(session.headers.get("referer")).toBe("https://home.qwencloud.com/");
    expect(query.headers.get("origin")).toBe("https://home.qwencloud.com");
    expect(query.headers.get("referer")).toBe(INTL_REFERER);
    expect(query.headers.get("content-type")).toBe("application/x-www-form-urlencoded");
    expect(query.headers.get("x-requested-with")).toBe("XMLHttpRequest");
    expect(query.headers.get("x-xsrf-token")).toBe("csrf-token");
    expect(query.headers.get("x-csrf-token")).toBe("csrf-token");

    const form = new URLSearchParams(String(query.init.body));
    expect([...form.keys()]).toEqual(["product", "action", "region", "sec_token", "params"]);
    expect(form.get("product")).toBe("sfm_bailian");
    expect(form.get("action")).toBe("IntlBroadScopeAspnGateway");
    expect(form.get("region")).toBe("ap-southeast-1");
    expect(form.get("sec_token")).toBe("sec-token");
    expect(JSON.parse(form.get("params") ?? "null")).toEqual({
      Api: USAGE_API,
      Data: { cornerstoneParam: INTL_CORNERSTONE },
      V: "1.0",
    });

    expect(response.schemaVersion).toBe("1.3.0");
    expect(response.requestId).toBe(request.requestId);
    expect(response.providerId).toBe(PROVIDER);
    expect(response.connectorId).toBe(PROVIDER);
    expect(response.accountRef).toBe(ACCOUNT_REF);
    expect(response.status).toBe("ok");
    expect(response.completedAtMs).toBe(NOW_MS);
    expect(response.report).toMatchObject({
      productKind: "quota",
      sourceKind: "browserSession",
      fetchedAtMs: NOW_MS,
      connectorVersion: CONNECTOR_VERSION,
    });
    expect(response.report.windows).toEqual([
      {
        id: "credits:5h",
        label: "Credits",
        windowSeconds: 18_000,
        unit: "percent",
        severity: "ok",
        resolvedFraction: 0.25,
        used: 25,
        resetsAtMs: 1_800_000_000_000,
      },
      {
        id: "credits:7d",
        label: "Credits",
        windowSeconds: 604_800,
        unit: "percent",
        severity: "ok",
        resolvedFraction: 0.5,
        used: 50,
        resetsAtMs: 1_800_100_000_000,
      },
    ]);
    expectNoModelFields(response.report);
    const encoded = JSON.stringify(response);
    expect(encoded).not.toContain(TOKEN);
    expect(encoded).not.toContain(LONG_COOKIE);
    expect(encoded).not.toContain("tfstk");
  });

  test("uses the session cookie with the China quota gateway and reports only its weekly bucket", async () => {
    const reply = Response.json({
      code: "200",
      data: quota({ per1WeekPercentage: 0.7913113, per1WeekResetTime: 1_786_716_480_000 }),
      successResponse: true,
    });
    const { fetcher, calls } = recordingFetcher([chinaSession(), reply]);
    const response = await alibabaTokenPlanConnector.fetchUsage({
      request: usageRequest(credential(LONG_COOKIE, true)),
      fetcher,
      nowMs: NOW_MS,
    });

    expect(calls).toHaveLength(2);
    const [session, query] = calls as [Call, Call];
    expect(session.method).toBe("GET");
    expect(session.url).toBe(CN_SESSION_URL);
    expect(session.headers.get("accept")).toBe(
      "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
    );
    expect(session.headers.get("referer")).toBe("https://bailian.console.aliyun.com/");
    expect(query.method).toBe("POST");
    const url = new URL(query.url);
    expect(url.origin + url.pathname).toBe("https://bailian-cs.console.aliyun.com/data/api.json");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      product: "sfm_bailian",
      action: "BroadScopeAspnGateway",
      api: USAGE_API,
    });
    for (const call of calls) {
      expect(call.headers.get("cookie")).toBe(LONG_COOKIE);
      expect(call.init.redirect).toBe("manual");
      expect(call.headers.get("authorization")).toBeNull();
      expect(call.headers.get("user-agent")).toMatch(CHROME_MAC_UA);
    }
    expect(query.headers.get("origin")).toBe("https://bailian.console.aliyun.com");
    expect(query.headers.get("referer")).toBe(CN_REFERER);
    expect(query.headers.get("x-xsrf-token")).toBe("csrf-token");

    const form = new URLSearchParams(String(query.init.body));
    expect(form.get("action")).toBe("BroadScopeAspnGateway");
    expect(form.get("region")).toBe("cn-beijing");
    expect(form.get("sec_token")).toBe("cn-sec-token");
    const gatewayParams = JSON.parse(form.get("params") ?? "null") as {
      Api: string;
      V: string;
      Data: { cornerstoneParam: Record<string, unknown> };
    };
    expect(gatewayParams).toMatchObject({
      Api: USAGE_API,
      V: "1.0",
      Data: {
        cornerstoneParam: {
          domain: "bailian.console.aliyun.com",
          console: "ONE_CONSOLE",
          protocol: "V2",
          productCode: "p_efm",
          consoleSite: "BAILIAN_ALIYUN",
          xsp_lang: "zh-CN",
          feTraceId: expect.any(String),
          feURL: `${CN_REFERER}#/efm/subscription/token-plan/personal`,
          switchUserType: 3,
          userNickName: "",
          userPrincipalName: "",
        },
      },
    });
    expect(gatewayParams.Data.cornerstoneParam).not.toHaveProperty("switchAgent");
    expect(String(gatewayParams.Data.cornerstoneParam["feTraceId"])).toMatch(UUID_PATTERN);

    expect(response.report.windows).toHaveLength(1);
    const weekly = response.report.windows[0]!;
    expect(weekly).toMatchObject({
      id: "credits:7d",
      label: "Credits",
      windowSeconds: 604_800,
      unit: "percent",
      severity: "ok",
      resolvedFraction: 0.7913113,
      resetsAtMs: 1_786_716_480_000,
    });
    expect(weekly.used).toBeCloseTo(79.13113, 6);
    expect(weekly).not.toHaveProperty("limit");
  });

  test("maps a workspace quota refusal to permissionDenied without secrets", async () => {
    const cookie = "session_id=test";
    const reply = Response.json({
      code: "200",
      successResponse: true,
      data: {
        success: false,
        httpStatus: 200,
        errorCode: "BailianGateway.Workspace.NotAuthorised",
      },
    });
    const { fetcher, calls } = recordingFetcher([chinaSession(), reply]);
    const error = await bridgeErrorFrom(() =>
      alibabaTokenPlanConnector.fetchUsage({
        request: usageRequest(credential(cookie, true)),
        fetcher,
        nowMs: NOW_MS,
      }),
    );
    expect(error.kind).toBe("permissionDenied");
    expect(calls).toHaveLength(2);
    expect(error.message).not.toContain(cookie);
    expect(error.message).not.toContain(TOKEN);
  });

  test("diagnoses a truncated stored Cookie without sending a request or leaking it", async () => {
    const cookie = "tfstk=synthetic-secret…";
    const { fetcher, calls } = recordingFetcher([internationalSession()]);
    const error = await bridgeErrorFrom(() =>
      alibabaTokenPlanConnector.fetchUsage({
        request: usageRequest(credential(cookie, true)),
        fetcher,
        nowMs: NOW_MS,
      }),
    );
    expect(error.kind).toBe("authRequired");
    expect(calls).toHaveLength(0);
    expect(error.message).not.toContain("synthetic-secret");
    expect(error.message).not.toContain("tfstk");
    expect(error.message).not.toContain("…");
    expect(error.message).not.toContain(TOKEN);
  });

  test("rejects API-key-only credentials without sending a request", async () => {
    const { fetcher, calls } = recordingFetcher([internationalSession()]);
    const error = await bridgeErrorFrom(() =>
      alibabaTokenPlanConnector.fetchUsage({
        request: usageRequest(TOKEN),
        fetcher,
        nowMs: NOW_MS,
      }),
    );
    expect(error.kind).toBe("invalidPolicy");
    expect(error.message).toBe("alibaba-token-plan usage requires the browser cookie credential");
    expect(calls).toHaveLength(0);
  });

  test("reports the monthly window when the plan exposes only that bucket", async () => {
    const reply = Response.json({
      data: quota({ per1MonthPercentage: 0.0104, per1MonthResetTime: 1_800_200_000_000 }),
    });
    const { fetcher, calls } = recordingFetcher([internationalSession(), reply]);
    const response = await alibabaTokenPlanConnector.fetchUsage({
      request: usageRequest(credential("session_id=test", false)),
      fetcher,
      nowMs: NOW_MS,
    });
    expect(calls).toHaveLength(2);
    expect(response.report.windows).toHaveLength(1);
    const monthly = response.report.windows[0]!;
    expect(monthly).toMatchObject({
      id: "credits:monthly",
      label: "Credits",
      windowSeconds: 2_592_000,
      unit: "percent",
      severity: "ok",
      resolvedFraction: 0.0104,
      resetsAtMs: 1_800_200_000_000,
    });
    expect(monthly.used).toBeCloseTo(1.04, 10);
    expect(monthly).not.toHaveProperty("limit");
  });

  test("fails closed when the stored console session has expired", async () => {
    const cookie = "session_id=expired";
    const reply = Response.json({
      code: "ConsoleNeedLogin",
      message: "You need to log in.",
      successResponse: false,
    });
    const { fetcher, calls } = recordingFetcher([internationalSession(), reply]);
    const error = await bridgeErrorFrom(() =>
      alibabaTokenPlanConnector.fetchUsage({
        request: usageRequest(credential(cookie, false)),
        fetcher,
        nowMs: NOW_MS,
      }),
    );
    expect(error.kind).toBe("authRequired");
    expect(calls).toHaveLength(2);
    expect(error.message).not.toContain(cookie);
    expect(error.message).not.toContain(TOKEN);
  });
});

describe("alibaba-token-plan post-switch failure and omitted-limit rules", () => {
  test("maps a gateway 403 to permissionDenied without leaking secrets", async () => {
    const cookie = "session_id=forbidden";
    const reply = Response.json({ message: "forbidden" }, { status: 403 });
    const { fetcher, calls } = recordingFetcher([internationalSession(), reply]);
    const error = await bridgeErrorFrom(() =>
      alibabaTokenPlanConnector.fetchUsage({
        request: usageRequest(credential(cookie, false)),
        fetcher,
        nowMs: NOW_MS,
      }),
    );
    expect(error.kind).toBe("permissionDenied");
    expect(calls).toHaveLength(2);
    expect(error.message).not.toContain(cookie);
    expect(error.message).not.toContain(TOKEN);
  });

  test("ends at the request deadline with a typed timeout", async () => {
    const cookie = "session_id=slow";
    const fetcher: Fetcher = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init.signal;
        if (signal === undefined || signal === null) {
          reject(new Error("missing request signal"));
          return;
        }
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    const error = await bridgeErrorFrom(() =>
      alibabaTokenPlanConnector.fetchUsage({
        request: usageRequest(credential(cookie, false), NOW_MS + 25),
        fetcher,
        nowMs: NOW_MS,
      }),
    );
    expect(error.kind).toBe("timeout");
    expect(error.message).not.toContain(cookie);
    expect(error.message).not.toContain(TOKEN);
  });

  test("omits an unreadable limit instead of showing it as zero", async () => {
    const reply = Response.json({
      successResponse: true,
      data: {
        DataV2: {
          data: {
            per5HourPercentage: "not-a-number",
            per1WeekPercentage: 0.3,
            per1WeekResetTime: 1_800_100_000_000,
          },
        },
      },
    });
    const { fetcher, calls } = recordingFetcher([internationalSession(), reply]);
    const response = await alibabaTokenPlanConnector.fetchUsage({
      request: usageRequest(credential("session_id=test", false)),
      fetcher,
      nowMs: NOW_MS,
    });
    expect(calls).toHaveLength(2);
    expect(response.report.windows.map((window) => window.id)).toEqual(["credits:7d"]);
    expect(response.report.windows[0]).toMatchObject({
      id: "credits:7d",
      severity: "ok",
      resolvedFraction: 0.3,
      resetsAtMs: 1_800_100_000_000,
    });
    expect(response.report.windows[0]?.used).toBeCloseTo(30, 10);
  });
});
