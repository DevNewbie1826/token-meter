/**
 * Alibaba QwenCloud Token Plan provider: apiKey auth module plus the quota
 * connector. The quota reader is the unchanged upstream copy at
 * bridge/upstream/copies/packages/ai/src/usage/alibaba-token-plan.ts (pinned
 * v19.8.15, 104132af441ab8eeff2c08f724d4a9b84228667e), run through the shared
 * fetchUpstreamUsage connection. Login, credential parse/serialize and the
 * provider facts stay ours, hand-ported from the pinned oh-my-pi checkout
 * (SHA 8500092296621a6826b7136e840f8a59ea338958):
 *
 *   packages/ai/src/registry/alibaba-token-plan.ts
 *     The apiKey login flow: region selection, the subscribe/auth URL, key
 *     validation, the browser Cookie header paste step and credential
 *     serialization. OMP's onPrompt steps map onto the bridge's structured
 *     LoginInputs first and the duplex requestInput channel second (region
 *     menu, key paste, cookie paste).
 *   packages/ai/src/registry/api-key-validation.ts
 *     validateApiKeyAgainstModelsEndpoint (GET {baseUrl}/models, Bearer).
 *   packages/catalog/src/wire/alibaba-token-plan.ts
 *     The credential parse/serialize contract ({token, cookie?, baseUrl?}).
 */

import type { ProviderDefinition } from "./definition";
import { BridgeError, isRecord } from "../protocol";
import type { BridgeRequest, BridgeSuccessResponse } from "../protocol";
import { callProviderHttp } from "../connectors/provider-http";
import type { Fetcher } from "../connectors/provider-http";
import { fetchUpstreamUsage, type LimitCall } from "../connectors/upstream";
import { alibabaTokenPlanUsageProvider } from "#upstream/usage/alibaba-token-plan";
import type { AuthEvents, AuthMethod, AuthModule, ConnectorModule, LoginInputs, LoginResult } from "../dispatch";

const PROVIDER_ID = "alibaba-token-plan";
const CONNECTOR_VERSION = "alibaba-token-plan-1";

// --- Credential wire contract (catalog/src/wire/alibaba-token-plan.ts) ---

const TOKEN_PATTERN = /^sk-[A-Za-z0-9._~+/-]+={0,2}$/;

type AlibabaTokenPlanSecret = {
  readonly token: string;
  readonly cookie?: string;
  readonly baseUrl?: string;
};

/** Ported parseAlibabaTokenPlanCredential: bare sk- token or serialized JSON. */
function parseAlibabaTokenPlanCredential(value: string): AlibabaTokenPlanSecret | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!trimmed.startsWith("{")) return TOKEN_PATTERN.test(trimmed) ? { token: trimmed } : null;
  let parsed: { token?: unknown; cookie?: unknown; baseUrl?: unknown };
  try {
    parsed = JSON.parse(trimmed) as { token?: unknown; cookie?: unknown; baseUrl?: unknown };
  } catch {
    return null;
  }
  if (typeof parsed.token !== "string" || !TOKEN_PATTERN.test(parsed.token.trim())) return null;
  if (parsed.cookie !== undefined && typeof parsed.cookie !== "string") return null;
  if (parsed.baseUrl !== undefined && typeof parsed.baseUrl !== "string") return null;
  const token = parsed.token.trim();
  const cookie = parsed.cookie?.trim();
  const baseUrl = parsed.baseUrl?.trim();
  if (baseUrl && !isHttpsBaseUrl(baseUrl)) return null;
  const credential: { token: string; cookie?: string; baseUrl?: string } = { token };
  if (cookie) credential.cookie = cookie;
  if (baseUrl) credential.baseUrl = baseUrl;
  return credential;
}

/** Ported serializeAlibabaTokenPlanCredential: bare token unless extra fields exist. */
function serializeAlibabaTokenPlanCredential(token: string, cookie: string, baseUrl?: string): string {
  const trimmedCookie = cookie.trim();
  const trimmedBaseUrl = baseUrl?.trim();
  if (!trimmedCookie && !trimmedBaseUrl) return token;
  const payload: { token: string; cookie?: string; baseUrl?: string } = { token };
  if (trimmedCookie) payload.cookie = trimmedCookie;
  if (trimmedBaseUrl) payload.baseUrl = trimmedBaseUrl;
  return JSON.stringify(payload);
}

// --- Quota reader wiring (unchanged copy) ---

const ALIBABA_TOKEN_PLAN_BASE_URL = "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1";
const ALIBABA_TOKEN_PLAN_CN_BASE_URL = "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1";
const INTERNATIONAL_AUTH_URL = "https://home.qwencloud.com/billing/subscription/token-plan-individual";
const CHINA_AUTH_URL = "https://www.aliyun.com/benefit/scene/tokenplan";

const INTL_SESSION_URL = "https://home.qwencloud.com/tool/user/info.json";
const CN_SESSION_URL = "https://bailian.console.aliyun.com/cn-beijing?tab=plan";
const USAGE_GATEWAY_HOSTS: ReadonlySet<string> = new Set([
  "cs-data.qwencloud.com",
  "bailian-cs.console.aliyun.com",
]);
const QUOTA_LIMIT = "quota";

/** Describes the two calls the unchanged copy makes so failures carry the right name. */
function quotaLimitCall(url: string): LimitCall | undefined {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return undefined;
    if (parsed.pathname === "/data/api.json" && USAGE_GATEWAY_HOSTS.has(parsed.hostname)) {
      return {
        limit: QUOTA_LIMIT,
        problem: (answer) => (isRecord(answer) && answer["code"] === "ConsoleNeedLogin" ? "authRequired" : undefined),
      };
    }
    if (url === INTL_SESSION_URL) return { limit: QUOTA_LIMIT };
    if (url === CN_SESSION_URL) return { limit: QUOTA_LIMIT, page: true };
  } catch {
    return undefined;
  }
  return undefined;
}

// --- Usage connector ---

export const alibabaTokenPlanConnector: ConnectorModule = {
  providerId: PROVIDER_ID,
  connectorVersion: CONNECTOR_VERSION,
  fetchUsage: fetchAlibabaTokenPlanUsage,
};

export async function fetchAlibabaTokenPlanUsage(input: {
  readonly request: BridgeRequest;
  readonly fetcher: Fetcher;
  readonly nowMs: number;
}): Promise<BridgeSuccessResponse> {
  const { request, fetcher, nowMs } = input;
  const credential = request.credential;
  if (credential !== undefined && credential.kind !== "none" && credential.kind !== "apiKey") {
    throw new BridgeError("invalidPolicy", `${PROVIDER_ID} usage requires an apiKey credential`);
  }
  if (credential?.kind === "apiKey") {
    const parsed = parseAlibabaTokenPlanCredential(credential.secret);
    if (parsed === null) {
      throw new BridgeError("invalidPolicy", `${PROVIDER_ID} credential secret is not a token-plan credential`);
    }
    if (parsed.cookie === undefined) {
      throw new BridgeError("invalidPolicy", "alibaba-token-plan usage requires the browser cookie credential");
    }
  }
  return fetchUpstreamUsage({
    reader: alibabaTokenPlanUsageProvider,
    request,
    fetcher,
    nowMs,
    connectorVersion: CONNECTOR_VERSION,
    sourceKind: "browserSession",
    endpointLabel: "Alibaba Token Plan usage",
    limitCall: quotaLimitCall,
  });
}

// --- Auth module (registry/alibaba-token-plan.ts, apiKey flow) ---

const VALIDATION_TIMEOUT_MS = 15_000;
const VALIDATION_FETCHER: Fetcher = (url, init) => fetch(url, init);

// OMP onPrompt messages, verbatim; the duplex requestInput channel is the
// bridge's stand-in for OMP's interactive prompts.
const REGION_PROMPT =
  "Select QwenCloud Token Plan region: 1=International (default), 2=China (Beijing), 3=Custom — enter 1, 2, or 3";
const CUSTOM_URL_PROMPT = "Enter custom Token Plan base URL";
const API_KEY_PROMPT = "Paste your QwenCloud Token Plan API key";
const INTL_COOKIE_PROMPT =
  "Optional quota reporting: open browser DevTools → Network, reload the Token Plan page, filter for api.json, and select the cs-data.qwencloud.com/data/api.json request whose api query ends in /tokenplan/personal/api/v2/usage. Copy Request Headers → Cookie, then paste the complete name=value; ... value here, or press Enter to skip.";
const CHINA_COOKIE_PROMPT =
  "Optional quota reporting: open browser DevTools → Network, reload the Token Plan page, filter for api.json, and select the bailian-cs.console.aliyun.com/data/api.json request whose api query ends in /tokenplan/personal/api/v2/usage. Copy Request Headers → Cookie, then paste the complete name=value; ... value here, or press Enter to skip.";

export const alibabaTokenPlanAuth: AuthModule = {
  providerId: PROVIDER_ID,
  methods: ["apiKey"],
  login: loginAlibabaTokenPlan,
};

export async function loginAlibabaTokenPlan(
  method: AuthMethod,
  inputs: LoginInputs,
  events: AuthEvents,
  signal: AbortSignal,
): Promise<LoginResult> {
  if (method !== "apiKey") {
    throw new BridgeError("invalidRequest", `${PROVIDER_ID} login only supports the apiKey method`);
  }
  try {
    return await runLogin(inputs, events, signal);
  } catch (error) {
    if (error instanceof BridgeError) {
      throw error;
    }
    if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
      throw new BridgeError("timeout", `${PROVIDER_ID} login was cancelled before completing`);
    }
    throw error;
  }
}

async function runLogin(inputs: LoginInputs, events: AuthEvents, signal: AbortSignal): Promise<LoginResult> {
  throwIfLoginAborted(signal);

  // OMP prompts for the region (1=International default, 2=China, 3=Custom);
  // the bridge first honors a structured apiBaseUrl input, then falls back to
  // the duplex prompt, then to the international default (OMP's !onPrompt
  // callers cannot exist here because the region is optional).
  const baseUrl = await resolveBaseUrl(inputs, events, signal);
  const isChina = baseUrl === ALIBABA_TOKEN_PLAN_CN_BASE_URL;
  events.onEvent({ type: "openUrl", url: isChina ? CHINA_AUTH_URL : INTERNATIONAL_AUTH_URL });

  const apiKey = await resolveApiKey(inputs, events, signal);
  if (apiKey === "") {
    throw new BridgeError("invalidRequest", "QwenCloud Token Plan login requires an API key");
  }

  events.onEvent({ type: "waiting", detail: "Validating API key..." });
  await validateApiKeyAgainstModelsEndpoint(apiKey, baseUrl, signal);

  const cookiePrompt = isChina ? CHINA_COOKIE_PROMPT : INTL_COOKIE_PROMPT;
  events.onEvent({ type: "pasteHint", detail: cookiePrompt });
  const rawCookie = await resolveCookieHeader(inputs, events, signal, cookiePrompt);
  const cookie = rawCookie.trim().replace(/^Cookie:\s*/i, "").trim();
  const cookieRequestHost = isChina ? "bailian-cs.console.aliyun.com" : "cs-data.qwencloud.com";
  if (
    cookie &&
    !cookie.split(";").some((segment) => {
      const separator = segment.indexOf("=");
      return separator > 0 && Boolean(segment.slice(0, separator).trim() && segment.slice(separator + 1).trim());
    })
  ) {
    throw new BridgeError(
      "invalidRequest",
      `Invalid QwenCloud Cookie header. Copy the complete Cookie request header from the ${cookieRequestHost} usage request, not a single cookie value.`,
    );
  }
  throwIfLoginAborted(signal);

  // Only a region diverging from the default international endpoint is
  // persisted, exactly like OMP's regionUrl.
  const regionUrl = baseUrl === ALIBABA_TOKEN_PLAN_BASE_URL ? undefined : baseUrl;
  return {
    credential: {
      kind: "apiKey",
      secret: serializeAlibabaTokenPlanCredential(apiKey, cookie, regionUrl),
    },
  };
}

/**
 * Resolves the region endpoint: structured apiBaseUrl input first, then OMP's
 * duplex region menu (1 default / 2 China / 3 custom URL follow-up). PORT NOTE:
 * a pasted HTTPS URL is accepted as the custom region directly; every other
 * unrecognized answer falls back to International exactly like OMP's else
 * branch.
 */
async function resolveBaseUrl(inputs: LoginInputs, events: AuthEvents, signal: AbortSignal): Promise<string> {
  const structured = normalizeBaseUrl(inputs.apiBaseUrl);
  if (structured !== undefined) {
    return structured;
  }
  if (events.requestInput === undefined) {
    return ALIBABA_TOKEN_PLAN_BASE_URL;
  }
  const choice = (
    await events.requestInput({ prompt: REGION_PROMPT, inputKind: "apiBaseUrl", sensitive: false }, signal)
  ).trim();
  throwIfLoginAborted(signal);
  if (choice === "2") {
    return ALIBABA_TOKEN_PLAN_CN_BASE_URL;
  }
  if (choice === "3") {
    const customUrl = (
      await events.requestInput({ prompt: CUSTOM_URL_PROMPT, inputKind: "apiBaseUrl", sensitive: false }, signal)
    )
      .trim()
      .replace(/\/+$/, "");
    throwIfLoginAborted(signal);
    if (customUrl === "") {
      throw new BridgeError("invalidRequest", "Custom URL is required for option 3");
    }
    return normalizeBaseUrl(customUrl) ?? ALIBABA_TOKEN_PLAN_BASE_URL;
  }
  if (/^https?:\/\//i.test(choice)) {
    return normalizeBaseUrl(choice) ?? ALIBABA_TOKEN_PLAN_BASE_URL;
  }
  return ALIBABA_TOKEN_PLAN_BASE_URL;
}

/** Structured apiKey input first; a missing/blank key falls back to the duplex paste prompt. */
async function resolveApiKey(inputs: LoginInputs, events: AuthEvents, signal: AbortSignal): Promise<string> {
  const structured = inputs.apiKey?.trim() ?? "";
  if (structured !== "" || events.requestInput === undefined) {
    return structured;
  }
  const pasted = (await events.requestInput({ prompt: API_KEY_PROMPT, inputKind: "text", sensitive: true }, signal)).trim();
  throwIfLoginAborted(signal);
  return pasted;
}

/**
 * Structured cookieHeader first (an explicitly blank string is a deliberate
 * skip, like OMP's allowEmpty answer); a missing input falls back to the
 * duplex cookie prompt where one is available.
 */
async function resolveCookieHeader(
  inputs: LoginInputs,
  events: AuthEvents,
  signal: AbortSignal,
  cookiePrompt: string,
): Promise<string> {
  if (inputs.cookieHeader !== undefined || events.requestInput === undefined) {
    return inputs.cookieHeader ?? "";
  }
  const pasted = await events.requestInput({ prompt: cookiePrompt, inputKind: "cookieHeader", sensitive: true }, signal);
  throwIfLoginAborted(signal);
  return pasted;
}

function normalizeBaseUrl(value: string | undefined): string | undefined {
  const trimmed = value?.trim().replace(/\/+$/, "");
  if (trimmed === undefined || trimmed === "") return undefined;
  if (!isHttpsBaseUrl(trimmed)) {
    throw new BridgeError("invalidRequest", "Alibaba Token Plan base URL must use HTTPS");
  }
  return trimmed;
}

function isHttpsBaseUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname !== "";
  } catch {
    return false;
  }
}

/** Ported validateApiKeyAgainstModelsEndpoint: GET {baseUrl}/models with Bearer. */
async function validateApiKeyAgainstModelsEndpoint(apiKey: string, baseUrl: string, signal: AbortSignal): Promise<void> {
  await callProviderHttp({
    call: {
      url: `${baseUrl}/models`,
      headers: { Authorization: `Bearer ${apiKey}` },
    },
    fetcher: VALIDATION_FETCHER,
    signal: AbortSignal.any([signal, AbortSignal.timeout(VALIDATION_TIMEOUT_MS)]),
    endpointLabel: "QwenCloud Token Plan key validation",
    extraSecrets: [apiKey],
  });
}

function throwIfLoginAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new BridgeError("timeout", `${PROVIDER_ID} login was cancelled before completing`);
  }
}

export const providerDefinition: ProviderDefinition = {
  id: "alibaba-token-plan",
  displayName: "Alibaba Token Plan",
  supportTier: "excluded",
  connectorTransport: "builtin-alibaba-token-plan",
  authMethods: ["apiKey"],
  credentialKinds: ["apiKey"],
  productKind: "quota",
  sourceKind: "browserSession",
  authorizationBasis: "browserSession",
  declaredUnit: "percent",
  declaredWindows: ["5h","7d"],
  pollingPolicy: "notPolled",
  loginFields: [{"method":"apiKey","kind":"cookieHeader","isOptional":true,"isSecure":true,"isMultiline":true},{"method":"apiKey","kind":"apiBaseUrl","isOptional":true,"isSecure":false,"isMultiline":false}],
  ompDerived: true,
};
