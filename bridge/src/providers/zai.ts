/**
 * Z.AI (GLM Coding Plan) provider.
 *
 * Usage is the unchanged upstream reader
 * packages/ai/src/usage/zai.ts at the pin in bridge/upstream/pin.json,
 * connected through the shared connection in ../connectors/upstream.ts:
 * GET https://api.z.ai/api/monitor/usage/quota/limit with the raw key as the
 * Authorization value verbatim (no "Bearer" prefix). The copy's extra
 * model-usage address carries no limit and is not asked.
 * The "no coding plan" answer of the quota address is noData.
 *
 * Login stays our own hand translation of:
 * - packages/catalog/src/compat/rules/auth/zai*.kdl (login config)
 * - packages/ai/src/registry/oauth/zai.ts (ZCode-like browser mint flow)
 *
 * Kept from the OMP login sources (same endpoints, client ids, request bodies):
 * - Browser login: authorization-code flow against chat.z.ai with client id
 *   client_P8X5CMWmlaRO9gyO-KSqtg and NO PKCE (ZCode parity), non-standard
 *   token body {provider, code, redirect_uri, state} to zcode.z.ai, then the
 *   business login POST /api/auth/z/login, GET /api/biz/customer/
 *   getCustomerInfo (default org/project), GET/POST .../api_keys (name
 *   "oh-my-pi", creation usageScene 1), then POST .../api_keys/{apiKey}/
 *   access_tokens {clientType:"zcode", clientVersion:"4.2.1"} -> a
 *   short-lived project access token (accessToken/expiresIn), because Z.ai
 *   retired the endpoint that revealed a key's secret. The biz token is kept
 *   in oauth.refresh to issue the next project token.
 *   OMP's manual paste race rides the duplex requestInput channel (see
 *   ../auth/refresh.ts waitForCallbackOrManualPaste) — never a tty.
 * - apiKey login: exact OMP validation request — POST
 *   https://api.z.ai/api/coding/paas/v4/chat/completions, model glm-5.2,
 *   messages [{role:"user",content:"ping"}], max_tokens 1, temperature 0.
 *
 * Login deviations from the OMP sources (with reasons):
 * - Browser callback is zcode://zai-auth/callback via duplex manual paste
 *   only. The App opens the emitted authorize URL; no native scheme handler
 *   takeover or loopback listener is needed or installed.
 * - OMP stores the project token in OAuthCredentials.access with the biz token
 *   in refresh; this module returns { kind: "oauth", oauth: { access, refresh,
 *   expiresAtMs, identity } } and renews the project token from the stored biz
 *   token before expiry or after a 401, returning refreshedCredential. Stored
 *   { kind: "apiKey" } credentials from earlier sign-ins and pasted keys keep
 *   working unchanged.
 * - OMP's interactive onPrompt paste becomes inputs.apiKey (the bridge wire
 *   carries the pasted key); the dashboard URL is surfaced via a pasteHint
 *   event instead of OMP's onAuth callback. OMP's onManualCodeInput callback
 *   race is ported onto AuthEvents.requestInput (see ../auth/refresh.ts).
 * - Mint helpers keep OMP's 30s per-request timeout but combine it with the
 *   login AbortSignal (the bridge contract requires honoring it); apiKey
 *   validation keeps OMP's 15s VALIDATION_TIMEOUT_MS.
 * - Visible login guidance (pasteHint/prompt/waiting) is Korean; OMP's
 *   English instructions are kept in meaning, not wording.
 * - The login base URL is fixed to https://api.z.ai (BridgeRequest carries no
 *   base URL).
 */

import type { UpstreamReader } from "#upstream/usage";
import { zaiUsageProvider } from "#upstream/usage/zai";
import type { ProviderDefinition } from "./definition";
import type { BrowserOpener } from "../auth/open-browser";
import { CallbackCancelledError, CallbackFailedError, generateCallbackState } from "../auth/loopback";
import { durableRotation, rethrowWithRefreshedCredential, waitForCallbackOrManualPaste } from "../auth/refresh";
import { callProviderHttp } from "../connectors/provider-http";
import type { Fetcher } from "../connectors/provider-http";
import { fetchUpstreamUsage } from "../connectors/upstream";
import type { LimitCall } from "../connectors/upstream";
import type { AuthEvents, AuthMethod, AuthModule, ConnectorModule, LoginInputs, LoginResult } from "../dispatch";
import { BridgeError, isRecord } from "../protocol";
import type { BridgeCredential, BridgeRequest, BridgeSuccessResponse, OAuthCredential } from "../protocol";

// ---------------------------------------------------------------------------
// Usage connector (unchanged upstream reader packages/ai/src/usage/zai.ts)
// ---------------------------------------------------------------------------

const CONNECTOR_VERSION = "zai-1";
const QUOTA_ENDPOINT = "https://api.z.ai/api/monitor/usage/quota/limit";
const PROJECT_TOKEN_ROTATION_WINDOW_MS = 60_000;

/** Only the quota answer carries limits. */
function zaiLimitCall(url: string): LimitCall | undefined {
  if (url !== QUOTA_ENDPOINT) {
    return undefined;
  }
  return { limit: "quota" };
}

/** The percentage of the service is rounded; the amounts, when it names both, are exact. */
const reader: UpstreamReader = {
  id: zaiUsageProvider.id,
  async fetchUsage(params, context) {
    const report = await zaiUsageProvider.fetchUsage(params, context);
    // An entry without any number says nothing; upstream makes an empty row of it.
    return report && { limits: report.limits.filter(({ amount }) => Object.values(amount).some(Number.isFinite)).map((limit) => {
      const { used, limit: cap } = limit.amount;
      return used === undefined || cap === undefined || cap <= 0 ? limit
        : { ...limit, amount: { ...limit.amount, usedFraction: used / cap } };
    }) };
  },
};

export const zaiConnector: ConnectorModule = {
  providerId: "zai",
  connectorVersion: CONNECTOR_VERSION,
  async fetchUsage({ request, fetcher, nowMs }): Promise<BridgeSuccessResponse> {
    const credential = request.credential;
    if (request.providerId !== "zai" || credential === undefined || credential.kind !== "oauth") {
      return await readZaiUsage({ request, fetcher, nowMs });
    }

    const signal = AbortSignal.timeout(Math.max(1, request.deadlineAtMs - nowMs));
    let active = credential;
    let refreshedCredential: OAuthCredential | undefined;
    try {
      if (zaiHasRefresh(active.oauth)
        && active.oauth.expiresAtMs !== undefined
        && active.oauth.expiresAtMs <= nowMs + PROJECT_TOKEN_ROTATION_WINDOW_MS) {
        active = await rotateZaiProjectToken({ credential: active, fetcher, signal, nowMs });
        refreshedCredential = active;
      } else if (!zaiHasRefresh(active.oauth)
        && active.oauth.expiresAtMs !== undefined
        && active.oauth.expiresAtMs <= nowMs) {
        throw new BridgeError("authRequired", "ZAI project token expired; sign in again");
      }

      try {
        const response = await readZaiUsage({ request: { ...request, credential: active }, fetcher, nowMs, signal });
        return refreshedCredential === undefined ? response : { ...response, refreshedCredential };
      } catch (error) {
        const retryWithRotation =
          error instanceof BridgeError
          && error.kind === "authRequired"
          && refreshedCredential === undefined
          && zaiHasRefresh(active.oauth);
        if (!retryWithRotation) {
          throw error;
        }
        active = await rotateZaiProjectToken({ credential: active, fetcher, signal, nowMs });
        refreshedCredential = active;
        const response = await readZaiUsage({ request: { ...request, credential: active }, fetcher, nowMs, signal });
        return { ...response, refreshedCredential };
      }
    } catch (error) {
      throw rethrowWithRefreshedCredential(error, refreshedCredential);
    }
  },
};

function readZaiUsage(input: {
  readonly request: BridgeRequest;
  readonly fetcher: Fetcher;
  readonly nowMs: number;
  readonly signal?: AbortSignal;
}): Promise<BridgeSuccessResponse> {
  return fetchUpstreamUsage({
    reader,
    request: input.request,
    fetcher: input.fetcher,
    nowMs: input.nowMs,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    connectorVersion: CONNECTOR_VERSION,
    sourceKind: "privateApi",
    endpointLabel: "ZAI quota endpoint",
    limitCall: zaiLimitCall,
  });
}

function zaiHasRefresh(oauth: OAuthCredential["oauth"]): boolean {
  return oauth.refresh !== undefined && oauth.refresh.trim() !== "";
}

// ---------------------------------------------------------------------------
// Auth module (OMP packages/ai/src/registry/zai.ts + registry/oauth/zai.ts)
// ---------------------------------------------------------------------------

const API_KEY_DASHBOARD_URL = "https://z.ai/manage-apikey/apikey-list";
const VALIDATION_BASE_URL = "https://api.z.ai/api/coding/paas/v4";
const VALIDATION_MODEL = "glm-5.2";
/** OMP VALIDATION_TIMEOUT_MS. */
const VALIDATION_TIMEOUT_MS = 15_000;

const CLIENT_ID = "client_P8X5CMWmlaRO9gyO-KSqtg";
const AUTHORIZE_URL = "https://chat.z.ai/api/oauth/authorize";
const TOKEN_URL = "https://zcode.z.ai/api/v1/oauth/token";
const BIZ_BASE = "https://api.z.ai";
const BUSINESS_LOGIN_URL = "https://api.z.ai/api/auth/z/login";
/** OMP's own key name so sign-in never mutates ZCode's `zcode-api-key`. */
const KEY_NAME = "oh-my-pi";
/** usageScene ZCode creates its keys with: 1 is the Coding Plan, 2 pay-as-you-go. */
const CODING_PLAN_USAGE_SCENE = 1;
const ZCODE_CLIENT_VERSION = "4.2.1";
const REDIRECT_URI = "zcode://zai-auth/callback";
/** OMP getJson/postJson per-request timeout. */
const BIZ_REQUEST_TIMEOUT_MS = 30_000;

const BROWSER_PASTE_HINT =
  "브라우저에서 Z.ai 로그인을 마친 뒤 최종 zcode:// 주소를 state 값까지 포함해 붙여넣어 주세요. Token Meter는 시스템 URL 처리기를 등록하지 않습니다.";

const platformZaiFetch: Fetcher = (url, init) => fetch(url, init);

export type ZaiLoginDeps = {
  readonly fetcher: Fetcher;
  /** Retained for caller compatibility; the App opens the openUrl event. */
  readonly openBrowser?: BrowserOpener;
};

/** Dispatch a zai login by method (tests inject deps; production uses fetch). */
export async function loginZai(
  method: AuthMethod,
  inputs: LoginInputs,
  events: AuthEvents,
  signal: AbortSignal,
  deps: ZaiLoginDeps,
): Promise<LoginResult> {
  if (method === "apiKey") {
    return await loginZaiApiKey(inputs, events, signal, deps);
  }
  if (method === "browser") {
    return await loginZaiBrowser(inputs, events, signal, deps);
  }
  throw new BridgeError("invalidRequest", `provider "zai" does not offer login method "${method}"`);
}

export const zaiAuth: AuthModule = {
  providerId: "zai",
  methods: ["apiKey", "browser"],
  login: (method, inputs, events, signal) => loginZai(method, inputs, events, signal, { fetcher: platformZaiFetch }),
  refresh: (credential, signal) => refreshZaiCredential(credential, signal),
};

/** OMP trimmedString: non-empty trimmed string or undefined. */
function trimmedString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function recordField(data: unknown, field: string): unknown {
  return isRecord(data) ? data[field] : undefined;
}

/**
 * OMP apiKey login: the pasted key arrives via inputs (the bridge wire
 * replaces OMP's interactive prompt), then the exact OMP validation request
 * runs against the coding-plan chat-completions endpoint.
 */
async function loginZaiApiKey(
  inputs: LoginInputs,
  events: AuthEvents,
  signal: AbortSignal,
  deps: ZaiLoginDeps,
): Promise<LoginResult> {
  const apiKey = inputs.apiKey?.trim() ?? "";
  if (apiKey === "") {
    throw new BridgeError("invalidRequest", "inputs.apiKey must carry the pasted Z.AI API key");
  }
  events.onEvent({
    type: "pasteHint",
    detail: `대시보드(${API_KEY_DASHBOARD_URL})에서 API 키를 복사해 입력해 주세요.`,
  });
  events.onEvent({ type: "waiting", detail: "API 키를 확인하는 중…" });

  await callProviderHttp({
    call: {
      url: `${VALIDATION_BASE_URL}/chat/completions`,
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      // OMP validateOpenAICompatibleApiKey body, verbatim.
      body: JSON.stringify({
        model: VALIDATION_MODEL,
        messages: [{ role: "user", content: "ping" }],
        max_tokens: 1,
        temperature: 0,
      }),
    },
    fetcher: deps.fetcher,
    signal: AbortSignal.any([signal, AbortSignal.timeout(VALIDATION_TIMEOUT_MS)]),
    endpointLabel: "zai API key validation endpoint",
  });

  return { credential: { kind: "apiKey", secret: apiKey } };
}

/**
 * OMP ZaiOAuthFlow: custom-scheme callback via manual paste, authorize URL without
 * PKCE, non-standard token exchange, then the business-API key mint.
 */
async function loginZaiBrowser(
  _inputs: LoginInputs,
  events: AuthEvents,
  signal: AbortSignal,
  deps: ZaiLoginDeps,
): Promise<LoginResult> {
  throwIfZaiCancelled(signal);
  const state = generateCallbackState();
  const authorizeUrl = `${AUTHORIZE_URL}?${new URLSearchParams({
    redirect_uri: REDIRECT_URI,
    response_type: "code",
    client_id: CLIENT_ID,
    state,
  }).toString()}`;
  events.onEvent({ type: "openUrl", url: authorizeUrl });
  events.onEvent({ type: "pasteHint", detail: BROWSER_PASTE_HINT });
  events.onEvent({ type: "waiting", detail: "브라우저 로그인을 기다리는 중…" });

  const code = await waitForZaiCallback(state, events, signal);
  throwIfZaiCancelled(signal);
  events.onEvent({ type: "waiting", detail: "인증 코드를 토큰으로 바꾸는 중…" });

  const exchanged = await exchangeZaiToken(code, state, REDIRECT_URI, deps.fetcher, signal);
  const bizToken = await zaiBusinessLogin(exchanged.access, deps.fetcher, signal);
  const project = await issueZaiProjectToken(bizToken, deps.fetcher, signal);
  const identity: Record<string, string> = {
    ...(exchanged.email !== undefined ? { email: exchanged.email } : {}),
    ...(exchanged.accountId !== undefined ? { accountId: exchanged.accountId } : {}),
  };
  const credential: OAuthCredential = {
    kind: "oauth",
    secret: project.access,
    oauth: {
      access: project.access,
      refresh: bizToken,
      expiresAtMs: project.expiresAtMs,
      ...(Object.keys(identity).length > 0 ? { identity } : {}),
    },
  };
  const accountLabel = exchanged.email ?? exchanged.accountId;
  return {
    credential,
    ...(accountLabel !== undefined ? { accountLabel } : {}),
  };
}

async function waitForZaiCallback(
  state: string,
  events: AuthEvents,
  signal: AbortSignal,
): Promise<string> {
  try {
    // The allowlisted custom scheme is pasted on the existing duplex channel.
    // Its state must match before any token exchange or key mint can begin.
    const callback = await waitForCallbackOrManualPaste({
      expectedState: state,
      requestInput: events.requestInput,
      prompt: { prompt: BROWSER_PASTE_HINT, inputKind: "redirectUrl", sensitive: true },
      signal,
    });
    return callback.code;
  } catch (error) {
    if (error instanceof CallbackCancelledError) {
      throw new BridgeError(
        "timeout",
        signal.aborted
          ? "Z.ai login cancelled while waiting for the browser callback"
          : "Z.ai login timed out waiting for the browser callback",
      );
    }
    if (error instanceof CallbackFailedError) {
      // The redirect carried our state nonce: a genuine provider-reported
      // authorization failure (e.g. the user denied the consent screen).
      throw new BridgeError("invalidRequest", error.message);
    }
    throw error;
  }
}

function throwIfZaiCancelled(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new BridgeError("timeout", "Z.ai login cancelled before token exchange");
  }
}

function zaiRequestSignal(signal: AbortSignal): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(BIZ_REQUEST_TIMEOUT_MS)]);
}

async function getZaiJson(
  url: string,
  headers: Readonly<Record<string, string>>,
  fetcher: Fetcher,
  signal: AbortSignal,
  endpointLabel: string,
): Promise<unknown> {
  const response = await callProviderHttp({
    call: { url, method: "GET", headers: { ...headers } },
    fetcher,
    signal: zaiRequestSignal(signal),
    endpointLabel,
  });
  return await response.json();
}

async function postZaiJson(
  url: string,
  body: Record<string, string | number>,
  headers: Readonly<Record<string, string>>,
  fetcher: Fetcher,
  signal: AbortSignal,
  endpointLabel: string,
): Promise<unknown> {
  const response = await callProviderHttp({
    call: { url, method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body) },
    fetcher,
    signal: zaiRequestSignal(signal),
    endpointLabel,
  });
  return await response.json();
}

/**
 * Z.ai's { code, msg, data, success } envelope: the token endpoint signals
 * success with code 0, the biz endpoints with code 200 / success true.
 * Accept both (OMP isSuccessCode); failure throws the envelope msg.
 */
function isSuccessCode(code: unknown): boolean {
  if (code == null) return true;
  if (typeof code === "number") return code === 0 || code === 200;
  if (typeof code === "string") return code === "0" || code === "200";
  return false;
}

function unwrapZaiEnvelope(body: unknown, operation: string): unknown {
  if (isRecord(body) && ("code" in body || "success" in body)) {
    if (body["success"] === false || !isSuccessCode(body["code"])) {
      const msg = typeof body["msg"] === "string" ? body["msg"] : `code ${String(body["code"])}`;
      // Z.ai reports a dead business session as HTTP 200 with code 401.
      const kind = body["code"] === 401 || body["code"] === "401" ? "authRequired" : "upstreamError";
      throw new BridgeError(kind, `Z.ai ${operation} failed: ${msg}`);
    }
    return "data" in body ? body["data"] : body;
  }
  return body;
}

type ZaiTokenExchange = {
  readonly access: string;
  readonly email?: string;
  readonly accountId?: string;
};

/** OMP exchangeToken: non-standard body (no grant_type/code_verifier). */
async function exchangeZaiToken(
  code: string,
  state: string,
  redirectUri: string,
  fetcher: Fetcher,
  signal: AbortSignal,
): Promise<ZaiTokenExchange> {
  const body = await postZaiJson(
    TOKEN_URL,
    { provider: "zai", code, redirect_uri: redirectUri, state },
    {},
    fetcher,
    signal,
    "zai token exchange endpoint",
  );
  const data = unwrapZaiEnvelope(body, "token exchange");
  const access = trimmedString(recordField(recordField(data, "zai"), "access_token"));
  if (access === undefined) {
    throw new BridgeError("malformedPayload", "Z.ai token response missing access token");
  }
  const user = recordField(data, "user");
  const rawEmail = recordField(user, "email");
  const email = typeof rawEmail === "string" ? rawEmail : undefined;
  const rawId = recordField(user, "id");
  const accountId =
    typeof rawId === "string" || typeof rawId === "number" ? String(rawId) : undefined;
  return {
    access,
    ...(email !== undefined ? { email } : {}),
    ...(accountId !== undefined ? { accountId } : {}),
  };
}

/** OMP businessLogin: exchange the OAuth access token for a biz token. */
async function zaiBusinessLogin(oauthAccessToken: string, fetcher: Fetcher, signal: AbortSignal): Promise<string> {
  const body = await postZaiJson(
    BUSINESS_LOGIN_URL,
    { token: oauthAccessToken },
    {},
    fetcher,
    signal,
    "zai business login endpoint",
  );
  const data = unwrapZaiEnvelope(body, "business login");
  const bizToken = trimmedString(recordField(data, "access_token")) ?? trimmedString(recordField(data, "accessToken"));
  if (bizToken === undefined) {
    throw new BridgeError("malformedPayload", "Z.ai business login returned no access token");
  }
  return bizToken;
}

type ZaiProjectToken = {
  readonly access: string;
  readonly expiresAtMs: number;
};

/**
 * OMP issueProjectToken: default org/project from getCustomerInfo -> find or
 * create the "oh-my-pi" Coding Plan key -> POST its ID to access_tokens for a
 * short-lived project token. Z.ai retired the endpoint that revealed a key's
 * secret, so no secret is copied; the key is resolved on every call, so a key
 * deleted in the console is recreated on the next renewal.
 */
async function issueZaiProjectToken(
  bizToken: string,
  fetcher: Fetcher,
  signal: AbortSignal,
  now: () => number = Date.now,
): Promise<ZaiProjectToken> {
  const auth: Readonly<Record<string, string>> = { Authorization: `Bearer ${bizToken}` };

  const customerBody = await getZaiJson(
    `${BIZ_BASE}/api/biz/customer/getCustomerInfo`,
    auth,
    fetcher,
    signal,
    "zai customer lookup endpoint",
  );
  const customer = unwrapZaiEnvelope(customerBody, "customer lookup");
  const organizations =
    isRecord(customer) && Array.isArray(customer["organizations"]) ? customer["organizations"] : [];
  const organization = organizations.find((org) => isRecord(org) && org["isDefault"]) ?? organizations[0];
  const projects =
    isRecord(organization) && Array.isArray(organization["projects"]) ? organization["projects"] : [];
  const project = projects.find((entry) => isRecord(entry) && entry["isDefault"]) ?? projects[0];
  const organizationId = trimmedString(recordField(organization, "organizationId"));
  const projectId = trimmedString(recordField(project, "projectId"));
  if (organizationId === undefined || projectId === undefined) {
    throw new BridgeError("malformedPayload", "Z.ai key provisioning failed: no organization/project on account");
  }

  const keysUrl = `${BIZ_BASE}/api/biz/v1/organization/${encodeURIComponent(organizationId)}/projects/${encodeURIComponent(projectId)}/api_keys`;
  const listedKeys = asZaiKeyArray(
    unwrapZaiEnvelope(
      await getZaiJson(keysUrl, auth, fetcher, signal, "zai api key list endpoint"),
      "api key list",
    ),
  );
  const existing = listedKeys.find((key) => key["name"] === KEY_NAME);
  let keyRecord: Record<string, unknown> | undefined = existing;
  if (keyRecord === undefined) {
    const createdBody = await postZaiJson(
      keysUrl,
      { name: KEY_NAME, usageScene: CODING_PLAN_USAGE_SCENE },
      auth,
      fetcher,
      signal,
      "zai api key create endpoint",
    );
    const created = unwrapZaiEnvelope(createdBody, "api key create");
    if (isRecord(created)) {
      keyRecord = created;
    }
  }

  const apiKey = trimmedString(recordField(keyRecord, "apiKey"));
  if (apiKey === undefined) {
    throw new BridgeError("malformedPayload", "Z.ai key provisioning returned no apiKey");
  }

  // The lifetime counts from this request, not the server's expiresAt, so local clock skew cannot extend it.
  const requestedAt = now();
  const issuedBody = await postZaiJson(
    `${keysUrl}/${encodeURIComponent(apiKey)}/access_tokens`,
    { clientType: "zcode", clientVersion: ZCODE_CLIENT_VERSION },
    auth,
    fetcher,
    signal,
    "zai project token endpoint",
  );
  const issued = unwrapZaiEnvelope(issuedBody, "project token");
  if (isRecord(issued) && issued["enable"] === false) {
    throw new BridgeError("upstreamError", "Z.ai declined to issue a project token (enable=false)");
  }
  const access = trimmedString(recordField(issued, "accessToken"));
  const expiresIn = recordField(issued, "expiresIn");
  if (access === undefined || typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    throw new BridgeError("malformedPayload", "Z.ai project token response is missing accessToken or expiresIn");
  }
  return { access, expiresAtMs: requestedAt + expiresIn * 1000 };
}

/**
 * OMP refreshZaiProjectTokenHook: issue the next project token from the biz
 * token kept in oauth.refresh. Z.ai offers no biz-token refresh, so its expiry
 * ends the session and asks for a new login.
 */
async function exchangeZaiProjectToken(input: {
  readonly credential: OAuthCredential;
  readonly fetcher: Fetcher;
  readonly signal: AbortSignal;
  readonly nowMs: number;
}): Promise<OAuthCredential> {
  const refresh = input.credential.oauth.refresh?.trim();
  if (refresh === undefined || refresh === "") {
    throw new BridgeError("authRequired", "Z.ai credentials predate project tokens; sign in again");
  }
  const project = await issueZaiProjectToken(refresh, input.fetcher, input.signal, () => input.nowMs);
  return {
    kind: "oauth",
    secret: project.access,
    oauth: {
      access: project.access,
      refresh,
      expiresAtMs: project.expiresAtMs,
      ...(input.credential.oauth.identity !== undefined ? { identity: input.credential.oauth.identity } : {}),
    },
  };
}

const rotateZaiProjectToken = durableRotation(exchangeZaiProjectToken);

/** AuthModule.refresh surface over the stored business token. */
export async function refreshZaiCredential(
  credential: BridgeCredential,
  signal: AbortSignal,
  fetcher: Fetcher = platformZaiFetch,
  nowMs: number = Date.now(),
): Promise<BridgeCredential> {
  if (credential.kind !== "oauth") {
    throw new BridgeError("invalidRequest", 'zai token refresh requires an "oauth" credential');
  }
  return await rotateZaiProjectToken({ credential, fetcher, signal, nowMs });
}

/** OMP asKeyArray: bare array or common wrappers (list/keys/apiKeys/records). */
function asZaiKeyArray(value: unknown): readonly Record<string, unknown>[] {
  if (Array.isArray(value)) {
    return value.filter((entry): entry is Record<string, unknown> => isRecord(entry));
  }
  if (isRecord(value)) {
    for (const field of ["list", "keys", "apiKeys", "records"]) {
      const entries = value[field];
      if (Array.isArray(entries)) {
        return entries.filter((entry): entry is Record<string, unknown> => isRecord(entry));
      }
    }
  }
  return [];
}

export const providerDefinition: ProviderDefinition = {
  id: "zai",
  displayName: "Z.ai",
  supportTier: "conditional",
  connectorTransport: "builtin-zai",
  authMethods: ["apiKey","browser"],
  credentialKinds: ["apiKey"],
  productKind: "quota",
  sourceKind: "privateApi",
  authorizationBasis: "apiKey",
  declaredUnit: "unknown",
  declaredWindows: ["5h","7d"],
  pollingPolicy: "notPolled",
  loginFields: [],
  ompDerived: true,
};
