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
 *   business-API key mint: POST /api/auth/z/login, GET /api/biz/customer/
 *   getCustomerInfo (default org/project), GET/POST .../api_keys (name
 *   "oh-my-pi"), GET .../api_keys/copy/{apiKey} -> `${apiKey}.${secretKey}`.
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
 * - OMP stores the minted key in OAuthCredentials.access with expires
 *   NEVER_EXPIRES and refresh ""; this module returns { kind: "apiKey",
 *   secret: "<id>.<secret>" } (bridge spec) and offers no refresh()/token
 *   rotation — the key is durable and OMP has no refresh path for it.
 * - OMP's interactive onPrompt paste becomes inputs.apiKey (the bridge wire
 *   carries the pasted key); the dashboard URL is surfaced via a pasteHint
 *   event instead of OMP's onAuth callback. OMP's onManualCodeInput callback
 *   race is ported onto AuthEvents.requestInput (see ../auth/refresh.ts).
 * - Mint helpers keep OMP's 30s per-request timeout but combine it with the
 *   login AbortSignal (the bridge contract requires honoring it); apiKey
 *   validation keeps OMP's 15s VALIDATION_TIMEOUT_MS.
 * - The login base URL is fixed to https://api.z.ai (BridgeRequest carries no
 *   base URL).
 */

import type { UpstreamReader } from "#upstream/usage";
import { zaiUsageProvider } from "#upstream/usage/zai";
import type { ProviderDefinition } from "./definition";
import type { BrowserOpener } from "../auth/open-browser";
import { CallbackCancelledError, CallbackFailedError, generateCallbackState } from "../auth/loopback";
import { waitForCallbackOrManualPaste } from "../auth/refresh";
import { callProviderHttp } from "../connectors/provider-http";
import type { Fetcher } from "../connectors/provider-http";
import { fetchUpstreamUsage } from "../connectors/upstream";
import type { LimitCall } from "../connectors/upstream";
import type { AuthEvents, AuthMethod, AuthModule, ConnectorModule, LoginInputs, LoginResult } from "../dispatch";
import { BridgeError, isRecord } from "../protocol";
import type { BridgeErrorKind } from "../protocol";

// ---------------------------------------------------------------------------
// Usage connector (unchanged upstream reader packages/ai/src/usage/zai.ts)
// ---------------------------------------------------------------------------

const CONNECTOR_VERSION = "zai-1";
const QUOTA_ENDPOINT = "https://api.z.ai/api/monitor/usage/quota/limit";
/** Copy: an account without a GLM Coding Plan answers this msg and is not an error. */
const NO_CODING_PLAN = /不存在\s*coding\s*plan|no\s+coding\s+plan/i;

/** Only the quota answer carries limits. */
function zaiLimitCall(url: string): LimitCall | undefined {
  if (url !== QUOTA_ENDPOINT) {
    return undefined;
  }
  return { limit: "quota", problem: zaiQuotaProblem };
}

const AMOUNTS = ["percentage", "currentValue", "usage", "remaining"] as const;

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

function zaiQuotaProblem(answer: unknown): BridgeErrorKind | undefined {
  if (!isRecord(answer)) return undefined;
  if (answer["success"] === true) {
    const limits = isRecord(answer["data"]) ? answer["data"]["limits"] : undefined;
    return Array.isArray(limits) && limits.every(isRecord) && limits.every((limit) => AMOUNTS.every((name) => limit[name] === undefined))
      ? "noData" : undefined;
  }
  const msg = answer["msg"];
  return typeof msg === "string" && NO_CODING_PLAN.test(msg) ? "noData" : undefined;
}

export const zaiConnector: ConnectorModule = {
  providerId: "zai",
  connectorVersion: CONNECTOR_VERSION,
  fetchUsage({ request, fetcher, nowMs }) {
    return fetchUpstreamUsage({
      reader,
      request,
      fetcher,
      nowMs,
      connectorVersion: CONNECTOR_VERSION,
      sourceKind: "privateApi",
      endpointLabel: "ZAI quota endpoint",
      limitCall: zaiLimitCall,
    });
  },
};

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
const REDIRECT_URI = "zcode://zai-auth/callback";
/** OMP getJson/postJson per-request timeout. */
const BIZ_REQUEST_TIMEOUT_MS = 30_000;

const BROWSER_PASTE_HINT =
  "Complete Z.ai login in your browser, then paste the final zcode:// callback URL including its state. Token Meter does not register a system URL handler.";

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
    detail: `Copy your API key from the dashboard (${API_KEY_DASHBOARD_URL}) and paste it when prompted.`,
  });
  events.onEvent({ type: "waiting", detail: "Validating API key..." });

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
    extraSecrets: [apiKey],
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
  events.onEvent({ type: "waiting", detail: "Waiting for browser authentication..." });

  const code = await waitForZaiCallback(state, events, signal);
  throwIfZaiCancelled(signal);
  events.onEvent({ type: "waiting", detail: "Exchanging authorization code for tokens..." });

  const exchanged = await exchangeZaiToken(code, state, REDIRECT_URI, deps.fetcher, signal);
  const mintedKey = await mintZaiApiKey(exchanged.access, deps.fetcher, signal);
  const accountLabel = exchanged.email ?? exchanged.accountId;
  return {
    credential: { kind: "apiKey", secret: mintedKey },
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
  extraSecrets: readonly string[],
): Promise<unknown> {
  const response = await callProviderHttp({
    call: { url, method: "GET", headers: { ...headers } },
    fetcher,
    signal: zaiRequestSignal(signal),
    endpointLabel,
    extraSecrets,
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
  extraSecrets: readonly string[],
): Promise<unknown> {
  const response = await callProviderHttp({
    call: { url, method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body) },
    fetcher,
    signal: zaiRequestSignal(signal),
    endpointLabel,
    extraSecrets,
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
      throw new BridgeError("upstreamError", `Z.ai ${operation} failed: ${msg}`);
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
    [],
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
    [oauthAccessToken],
  );
  const data = unwrapZaiEnvelope(body, "business login");
  const bizToken = trimmedString(recordField(data, "access_token")) ?? trimmedString(recordField(data, "accessToken"));
  if (bizToken === undefined) {
    throw new BridgeError("malformedPayload", "Z.ai business login returned no access token");
  }
  return bizToken;
}

/**
 * OMP mintZaiApiKey: business-login -> default org/project from
 * getCustomerInfo -> find/create the "oh-my-pi" key -> copy its secret ->
 * `${apiKey}.${secretKey}`. List entries mask the secret, so the copy
 * endpoint is always used (OMP comment kept in spirit).
 */
async function mintZaiApiKey(oauthAccessToken: string, fetcher: Fetcher, signal: AbortSignal): Promise<string> {
  const bizToken = await zaiBusinessLogin(oauthAccessToken, fetcher, signal);
  const auth: Readonly<Record<string, string>> = { Authorization: `Bearer ${bizToken}` };
  const secrets = [oauthAccessToken, bizToken];

  const customerBody = await getZaiJson(
    `${BIZ_BASE}/api/biz/customer/getCustomerInfo`,
    auth,
    fetcher,
    signal,
    "zai customer lookup endpoint",
    secrets,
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

  const keysUrl = `${BIZ_BASE}/api/biz/v1/organization/${organizationId}/projects/${projectId}/api_keys`;
  const listedKeys = asZaiKeyArray(
    unwrapZaiEnvelope(
      await getZaiJson(keysUrl, auth, fetcher, signal, "zai api key list endpoint", secrets),
      "api key list",
    ),
  );
  const existing = listedKeys.find((key) => key["name"] === KEY_NAME);
  let keyRecord: Record<string, unknown> | undefined = existing;
  if (keyRecord === undefined) {
    const createdBody = await postZaiJson(
      keysUrl,
      { name: KEY_NAME },
      auth,
      fetcher,
      signal,
      "zai api key create endpoint",
      secrets,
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

  const copiedBody = await getZaiJson(
    `${keysUrl}/copy/${encodeURIComponent(apiKey)}`,
    auth,
    fetcher,
    signal,
    "zai api key copy endpoint",
    [...secrets, apiKey],
  );
  const copied = unwrapZaiEnvelope(copiedBody, "api key copy");
  const secretKey = trimmedString(recordField(copied, "secretKey"));
  if (secretKey === undefined) {
    throw new BridgeError("malformedPayload", "Z.ai key provisioning returned no secretKey");
  }

  return `${apiKey}.${secretKey}`;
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
