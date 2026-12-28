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
import type { UpstreamReader } from "#upstream/usage";
import { minimaxCodeUsageProvider } from "#upstream/usage/minimax-code";
import type { ProviderDefinition } from "./definition";
import type { AuthEvents, AuthMethod, AuthModule, ConnectorModule, LoginInputs, LoginResult } from "../dispatch";
import { callProviderHttp, type Fetcher } from "../connectors/provider-http";
import { fetchUpstreamUsage } from "../connectors/upstream";
import { BridgeError, isRecord } from "../protocol";
import type { BridgeErrorKind } from "../protocol";

const PROVIDER_ID = "minimax-code";
const CONNECTOR_VERSION = "minimax-code-1";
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
 * MiniMax reports failures inside HTTP 200. Only these codes speak about the
 * key, see https://platform.minimax.io/docs/api-reference/errorcode ; nearly
 * all others ask to try again later.
 */
const STATUS_PROBLEMS = new Map<number, BridgeErrorKind>([
  [1002, "rateLimited"],
  [1004, "authRequired"],
  [2049, "authRequired"],
  // Not a key of this plan.
  [2057, "authRequired"],
]);
/** A rate limit of the plan; at this address also: no active subscription. */
const PLAN_STATUS = 2062;
const WINDOWS = ["interval", "weekly"] as const;

/** The reader leaves out a model that is not in the plan: both windows unlimited, with zero totals. */
function isUnavailableBucket(value: unknown): boolean {
  return isRecord(value)
    && finiteNumber(value["current_interval_total_count"]) === 0
    && finiteNumber(value["current_weekly_total_count"]) === 0
    && finiteNumber(value["current_interval_status"]) === 3
    && finiteNumber(value["current_weekly_status"]) === 3;
}

/** A named model of which nothing can be shown: the service gives counts, but no percentage and no state. */
function saysNothing(value: unknown): boolean {
  return isRecord(value) && typeof value["model_name"] === "string" && WINDOWS.every((name) =>
    finiteNumber(value[`current_${name}_remaining_percent`]) === undefined
      && ![2, 3].includes(finiteNumber(value[`current_${name}_status`]) ?? 0));
}

/** Upstream leaves out a window without a limit when it has no percentage. Nothing of it is used. */
function withUnlimited(value: unknown): unknown {
  if (!isRecord(value) || isUnavailableBucket(value)) return value;
  const unlimited = WINDOWS.filter((name) => finiteNumber(value[`current_${name}_status`]) === 3
    && finiteNumber(value[`current_${name}_remaining_percent`]) === undefined);
  return { ...value, ...Object.fromEntries(unlimited.map((name) => [`current_${name}_remaining_percent`, 100])) };
}

const reader: UpstreamReader = {
  id: minimaxCodeUsageProvider.id,
  fetchUsage: (params, context) => minimaxCodeUsageProvider.fetchUsage(params, {
    ...context,
    fetch: async (target, init) => {
      const response = await context.fetch(target, init);
      const answer: unknown = response.ok ? await response.clone().json().catch(() => undefined) : undefined;
      return isRecord(answer) && Array.isArray(answer["model_remains"])
        ? Response.json({ ...answer, model_remains: answer["model_remains"].map(withUnlimited) }) : response;
    },
  }),
};

function statusOf(answer: unknown): number | undefined {
  return isRecord(answer) && isRecord(answer["base_resp"]) ? finiteNumber(answer["base_resp"]["status_code"]) : undefined;
}

function quotaProblem(answer: unknown): BridgeErrorKind | undefined {
  if (!isRecord(answer)) return undefined;
  const status = statusOf(answer);
  if (status === undefined) return undefined;
  if (status !== 0) return STATUS_PROBLEMS.get(status) ?? "upstreamError";
  const remains = answer["model_remains"];
  return Array.isArray(remains) && remains.every((value) => isUnavailableBucket(value) || saysNothing(value)) ? "noData" : undefined;
}

function throwIfLoginCancelled(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new BridgeError("timeout", "MiniMax Token Plan login cancelled");
  }
}

export const minimaxCodeConnector: ConnectorModule = {
  providerId: PROVIDER_ID,
  connectorVersion: CONNECTOR_VERSION,
  async fetchUsage({ request, fetcher, nowMs }) {
    let status: number | undefined;
    return await fetchUpstreamUsage({
      reader,
      request,
      fetcher,
      nowMs,
      connectorVersion: CONNECTOR_VERSION,
      sourceKind: "firstPartyApi",
      endpointLabel: "MiniMax Token Plan remains",
      limitCall: () => ({ limit: "quota", problem: (answer) => {
        status = statusOf(answer);
        return quotaProblem(answer);
      } }),
    }).catch((error: unknown) => {
      if (status !== PLAN_STATUS) throw error;
      throw new BridgeError("upstreamError", "MiniMax 요청 한도에 도달했거나 이용 중인 요금제가 없습니다. 구독 상태를 확인해 주세요.");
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
