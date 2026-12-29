/**
 * Umans provider. Quota usage comes from the unchanged upstream reader
 * packages/ai/src/usage/umans.ts (pinned under bridge/upstream) through the
 * shared upstream connection.
 *
 * Login stays our own hand translation of
 * packages/ai/src/registry/umans.ts,
 * packages/ai/src/registry/api-key-login.ts and
 * packages/ai/src/registry/api-key-validation.ts
 * @ 8500092296621a6826b7136e840f8a59ea338958.
 *
 * Auth is a dashboard API key from https://app.umans.ai/billing, validated
 * exactly like OMP's createApiKeyLogin with the Anthropic-compatible probe
 * (validateAnthropicCompatibleApiKey: POST
 * https://api.code.umans.ai/v1/messages, x-api-key + anthropic-version
 * 2023-06-01 headers, model umans-coder, one "ping" user message,
 * max_tokens 1, 15s timeout) before the credential is returned.
 */
import { umansUsageProvider } from "#upstream/usage/umans";
import type { ProviderDefinition } from "./definition";
import type { AuthEvents, AuthMethod, AuthModule, ConnectorModule, LoginInputs, LoginResult } from "../dispatch";
import { fetchUpstreamUsage } from "../connectors/upstream";
import { callProviderHttp, type Fetcher } from "../connectors/provider-http";
import { BridgeError, isRecord } from "../protocol";
import type { BridgeErrorKind } from "../protocol";

const PROVIDER_ID = "umans";
const CONNECTOR_VERSION = "umans-1";
const AUTH_URL = "https://app.umans.ai/billing";
/**
 * OMP validation baseUrl "https://api.code.umans.ai" + "/v1/messages"; the
 * trailing-/v1 strip in normalizeAnthropicCompatibleBaseUrl is a no-op for
 * this fixed host.
 */
const VALIDATION_URL = "https://api.code.umans.ai/v1/messages";
/** OMP validation model in packages/ai/src/registry/umans.ts. */
const VALIDATION_MODEL = "umans-coder";
/** OMP VALIDATION_TIMEOUT_MS in packages/ai/src/registry/api-key-validation.ts. */
const VALIDATION_TIMEOUT_MS = 15_000;
const PASTE_HINT = "Umans 대시보드의 API Keys에서 API 키를 만들거나 복사해 입력해 주세요.";

const platformFetch: Fetcher = (url, init) => fetch(url, init);

/** Injectable login dependencies; unit tests supply a recording fetcher. */
export type UmansLoginDeps = {
  readonly fetcher?: Fetcher;
};

function cancelled(): never {
  throw new BridgeError("timeout", "Umans login cancelled");
}

/** A refusal sent inside HTTP 200, in the Anthropic-compatible error shape. */
function refusalKind(answer: unknown): BridgeErrorKind | undefined {
  if (!isRecord(answer)) return undefined;
  const error = answer["error"];
  if (answer["type"] !== "error" && !isRecord(error)) return undefined;
  const type = isRecord(error) ? error["type"] : undefined;
  if (type === "permission_error") return "permissionDenied";
  if (type === "rate_limit_error") return "rateLimited";
  if (typeof type === "string" && type !== "" && type !== "authentication_error") return "upstreamError";
  return "authRequired";
}

export const umansConnector: ConnectorModule = {
  providerId: PROVIDER_ID,
  connectorVersion: CONNECTOR_VERSION,
  fetchUsage({ request, fetcher, nowMs }) {
    return fetchUpstreamUsage({
      reader: umansUsageProvider,
      request,
      fetcher,
      nowMs,
      connectorVersion: CONNECTOR_VERSION,
      sourceKind: "firstPartyApi",
      endpointLabel: "Umans usage",
      limitCall: (url) => ({ limit: url, answerFields: ["limits", "usage", "window", "plan"] }),
    });
  },
};

export async function loginUmans(
  method: AuthMethod,
  inputs: LoginInputs,
  events: AuthEvents,
  signal: AbortSignal,
  deps: UmansLoginDeps = {},
): Promise<LoginResult> {
  if (signal.aborted) {
    cancelled();
  }
  if (method !== "apiKey") {
    throw new BridgeError("invalidRequest", "Umans supports only apiKey login");
  }
  events.onEvent({ type: "openUrl", url: AUTH_URL });
  events.onEvent({ type: "pasteHint", detail: PASTE_HINT });
  if (signal.aborted) {
    cancelled();
  }
  const secret = inputs.apiKey?.trim() ?? "";
  if (secret === "") {
    throw new BridgeError("invalidRequest", "Umans API key is required");
  }

  // OMP createApiKeyLogin -> validateAnthropicCompatibleApiKey, exact request shape.
  events.onEvent({ type: "waiting", detail: "API 키를 확인하는 중…" });
  const validation = await callProviderHttp({
    call: {
      url: VALIDATION_URL,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "anthropic-version": "2023-06-01",
        "x-api-key": secret,
      },
      body: JSON.stringify({
        model: VALIDATION_MODEL,
        messages: [{ role: "user", content: "ping" }],
        max_tokens: 1,
      }),
    },
    fetcher: deps.fetcher ?? platformFetch,
    signal: AbortSignal.any([signal, AbortSignal.timeout(VALIDATION_TIMEOUT_MS)]),
    endpointLabel: "Umans key validation",
  });
  const refusal = refusalKind(await validation.json());
  if (refusal !== undefined) {
    throw new BridgeError(refusal, "Umans 키 확인이 거부되었습니다.");
  }

  return { credential: { kind: "apiKey", secret } };
}

export const umansAuth: AuthModule = {
  providerId: PROVIDER_ID,
  methods: ["apiKey"],
  login: loginUmans,
};

export const providerDefinition: ProviderDefinition = {
  id: "umans",
  displayName: "Umans",
  supportTier: "conditional",
  connectorTransport: "builtin-umans",
  authMethods: ["apiKey"],
  credentialKinds: ["apiKey"],
  productKind: "quota",
  sourceKind: "firstPartyApi",
  authorizationBasis: "apiKey",
  declaredUnit: "requests",
  declaredWindows: ["5h"],
  pollingPolicy: "notPolled",
  loginFields: [],
  ompDerived: true,
};
