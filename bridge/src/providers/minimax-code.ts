/**
 * MiniMax Token Plan (international) provider.
 *
 * Usage is the unchanged upstream reader packages/ai/src/usage/minimax-code.ts
 * at the pin in bridge/upstream/pin.json, connected through the shared adapter
 * in ../connectors/upstream.ts: GET https://api.minimax.io/v1/token_plan/remains
 * with Bearer auth, where `base_resp.status_code` is the real success signal
 * (MiniMax answers HTTP 200 even for rejected credentials). Our wire has no
 * configured base URL for this provider, so the reader uses its international
 * default host. Upstream notes, window durationMs, scope and metadata have no
 * TokenMeter/1.3.0 field and are dropped by the connection.
 *
 * Login and key validation stay our hand translation of
 *   packages/ai/src/registry/oauth/minimax-code.ts
 *   packages/ai/src/registry/api-key-login.ts
 *   packages/ai/src/registry/api-key-validation.ts
 * @ 8500092296621a6826b7136e840f8a59ea338958.
 *
 * Auth is not OAuth: open the Token Plan subscribe page and paste the API
 * key, then validate it exactly like OMP's createApiKeyLogin with a
 * chat-completions probe (validateOpenAICompatibleApiKey: POST
 * https://api.minimax.io/v1/chat/completions, model MiniMax-M3, one "ping"
 * user message, max_tokens 1, temperature 0, 15s timeout) before the
 * credential is returned.
 */
import { minimaxCodeUsageProvider } from "#upstream/usage/minimax-code";
import type { ProviderDefinition } from "./definition";
import type { AuthEvents, AuthMethod, AuthModule, ConnectorModule, LoginInputs, LoginResult } from "../dispatch";
import { callProviderHttp, type Fetcher } from "../connectors/provider-http";
import { fetchUpstreamUsage, type LimitCall } from "../connectors/upstream";
import { BridgeError, isRecord } from "../protocol";
import type { BridgeErrorKind } from "../protocol";

const PROVIDER_ID = "minimax-code";
const CONNECTOR_VERSION = "minimax-code-1";
const QUOTA_LIMIT = "quota";
const AUTH_URL = "https://platform.minimax.io/subscribe/token-plan";
/** OMP API_BASE_URL_INTL + the chat-completions path appended by validateOpenAICompatibleApiKey. */
const VALIDATION_URL = "https://api.minimax.io/v1/chat/completions";
/** OMP VALIDATION_MODEL in packages/ai/src/registry/oauth/minimax-code.ts. */
const VALIDATION_MODEL = "MiniMax-M3";
/** OMP VALIDATION_TIMEOUT_MS in packages/ai/src/registry/api-key-validation.ts. */
const VALIDATION_TIMEOUT_MS = 15_000;

const platformFetch: Fetcher = (url, init) => fetch(url, init);

/** Injectable login dependencies; unit tests supply a recording fetcher. */
export type MiniMaxLoginDeps = {
  readonly fetcher?: Fetcher;
};

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return undefined;
}

/**
 * The upstream answer for a model outside the plan has both windows status 3
 * (unlimited) and zero totals; the reader drops those buckets and returns null
 * when nothing else is left. MiniMax also reports a rejected key inside HTTP
 * 200 as a non-zero `base_resp.status_code`.
 */
function isUnavailableBucket(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }
  return (
    finiteNumber(value["current_interval_total_count"]) === 0 &&
    finiteNumber(value["current_weekly_total_count"]) === 0 &&
    finiteNumber(value["current_interval_status"]) === 3 &&
    finiteNumber(value["current_weekly_status"]) === 3
  );
}

function minimaxProblem(answer: unknown): BridgeErrorKind | undefined {
  if (!isRecord(answer)) {
    return undefined;
  }
  const baseResp = answer["base_resp"];
  if (!isRecord(baseResp)) {
    return undefined;
  }
  const statusCode = finiteNumber(baseResp["status_code"]);
  if (statusCode === undefined) {
    return undefined;
  }
  if (statusCode !== 0) {
    return "authRequired";
  }
  const remains = answer["model_remains"];
  if (!Array.isArray(remains)) {
    return undefined;
  }
  if (remains.length === 0 || remains.every(isUnavailableBucket)) {
    return "noData";
  }
  return undefined;
}

function minimaxLimitCall(): LimitCall {
  return { limit: QUOTA_LIMIT, problem: minimaxProblem };
}

function throwIfLoginCancelled(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new BridgeError("timeout", "MiniMax Token Plan login cancelled");
  }
}

export const minimaxCodeConnector: ConnectorModule = {
  providerId: PROVIDER_ID,
  connectorVersion: CONNECTOR_VERSION,
  fetchUsage({ request, fetcher, nowMs }) {
    return fetchUpstreamUsage({
      reader: minimaxCodeUsageProvider,
      request,
      fetcher,
      nowMs,
      connectorVersion: CONNECTOR_VERSION,
      sourceKind: "firstPartyApi",
      endpointLabel: "MiniMax Token Plan remains",
      limitCall: minimaxLimitCall,
    });
  },
};

export async function loginMiniMaxCode(
  method: AuthMethod,
  inputs: LoginInputs,
  events: AuthEvents,
  signal: AbortSignal,
  deps: MiniMaxLoginDeps = {},
): Promise<LoginResult> {
  throwIfLoginCancelled(signal);
  if (method !== "apiKey") {
    throw new BridgeError("invalidRequest", "MiniMax Token Plan supports only apiKey login");
  }
  events.onEvent({ type: "openUrl", url: AUTH_URL });
  events.onEvent({
    type: "pasteHint",
    detail: "Subscribe to Token Plan and copy your API key. Paste your MiniMax Token Plan API key.",
  });
  throwIfLoginCancelled(signal);
  const secret = inputs.apiKey?.trim() ?? "";
  if (secret === "") {
    throw new BridgeError("invalidRequest", "MiniMax Token Plan API key is required");
  }

  // OMP createApiKeyLogin -> validateOpenAICompatibleApiKey, exact request shape.
  events.onEvent({ type: "waiting", detail: "Validating API key..." });
  await callProviderHttp({
    call: {
      url: VALIDATION_URL,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify({
        model: VALIDATION_MODEL,
        messages: [{ role: "user", content: "ping" }],
        max_tokens: 1,
        temperature: 0,
      }),
    },
    fetcher: deps.fetcher ?? platformFetch,
    signal: AbortSignal.any([signal, AbortSignal.timeout(VALIDATION_TIMEOUT_MS)]),
    endpointLabel: "MiniMax Token Plan key validation",
    extraSecrets: [secret],
  });

  return { credential: { kind: "apiKey", secret } };
}

export const minimaxCodeAuth: AuthModule = {
  providerId: PROVIDER_ID,
  methods: ["apiKey"],
  login: loginMiniMaxCode,
};

export const providerDefinition: ProviderDefinition = {
  id: "minimax-code",
  displayName: "MiniMax Code",
  supportTier: "conditional",
  connectorTransport: "builtin-minimax-code",
  authMethods: ["apiKey"],
  credentialKinds: ["apiKey"],
  productKind: "quota",
  sourceKind: "firstPartyApi",
  authorizationBasis: "apiKey",
  declaredUnit: "percent",
  declaredWindows: ["weekly"],
  pollingPolicy: "notPolled",
  loginFields: [],
  ompDerived: true,
};
