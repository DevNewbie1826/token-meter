/**
 * Synthetic provider. Login is ours: a dashboard API key validated against
 * GET /openai/v1/models (hand-ported from packages/ai/src/registry/
 * api-key-login.ts and api-key-validation.ts @ 8500092296621a6826b7136e840f8a59ea338958).
 *
 * Usage is the unchanged upstream reader
 * packages/ai/src/usage/synthetic.ts at the pin in bridge/upstream/pin.json,
 * connected through the shared adapter in ../connectors/upstream.ts: GET
 * https://api.synthetic.new/v2/quotas with Bearer auth, one weekly percent
 * window from planWeeklyLimit.
 */
import { fetchUpstreamUsage } from "../connectors/upstream";
import type { UpstreamLimit, UpstreamReader } from "#upstream/usage";
import { syntheticUsageProvider } from "#upstream/usage/synthetic";
import type { ProviderDefinition } from "./definition";
import type { AuthEvents, AuthMethod, AuthModule, ConnectorModule, LoginInputs, LoginResult } from "../dispatch";
import { callProviderHttp, type Fetcher } from "../connectors/provider-http";
import { BridgeError, isRecord } from "../protocol";
import type { BridgeErrorKind } from "../protocol";

const PROVIDER_ID = "synthetic";
const CONNECTOR_VERSION = "synthetic-1";
const MODELS_URL = "https://api.synthetic.new/openai/v1/models";
const DASHBOARD_URL = "https://dev.synthetic.new/docs/api/overview";
const PASTE_HINT = "Synthetic 대시보드에서 API 키를 복사해 입력해 주세요.";
/** OMP `VALIDATION_TIMEOUT_MS` in packages/ai/src/registry/api-key-validation.ts. */
const VALIDATION_TIMEOUT_MS = 15_000;

const platformFetch: Fetcher = (url, init) => fetch(url, init);

export type SyntheticLoginDeps = {
  readonly fetcher?: Fetcher;
};

/**
 * An answer recorded before the plan's weekly limit has the requests of five
 * hours and the credits of a week in dollars. The copy no longer reads them.
 */
function earlierLimits(answer: unknown): UpstreamLimit[] {
  if (!isRecord(answer)) return [];
  const { rollingFiveHourLimit: requests, weeklyTokenLimit: credits } = answer;
  const limits: UpstreamLimit[] = [];
  if (isRecord(requests)) {
    const remaining = finiteNumber(requests["remaining"]), limit = finiteNumber(requests["max"]);
    // Less than nothing left cannot be; such a row is for the app to refuse.
    const used = limit === undefined || remaining === undefined || remaining < 0 ? undefined : limit - remaining;
    limits.push(limitOf("synthetic:requests:5h", "Synthetic Requests", { id: "5h" }, { unit: "requests", used, limit, remaining }));
  }
  if (isRecord(credits)) {
    const remaining = dollars(credits["remainingCredits"]), limit = dollars(credits["maxCredits"]);
    const percent = finiteNumber(credits["percentRemaining"]);
    const share = percent === undefined ? undefined : Math.min(Math.max(1 - percent / 100, 0), 1);
    // The percentage is exact, the dollars are rounded.
    const used = limit === undefined ? undefined
      : share !== undefined ? share * limit : remaining === undefined ? undefined : limit - remaining;
    const row = limitOf("synthetic:usd:7d", "Synthetic Credits", { id: "7d" }, {
      unit: "usd", used, limit, remaining: share === undefined || limit === undefined ? remaining : undefined,
    });
    limits.push(share === undefined || limit !== undefined ? row : { ...row, amount: { ...row.amount, usedFraction: share } });
  }
  return limits.filter(({ amount }) => Object.keys(amount).length > 1);
}

function limitOf(id: string, label: string, window: { readonly id: string }, amount: Record<"used" | "limit" | "remaining", number | undefined> & {
  readonly unit: "requests" | "usd";
}): UpstreamLimit {
  const { unit, used, limit, remaining } = amount;
  return { id, label, window, amount: {
    unit,
    ...(used === undefined ? {} : { used }),
    ...(limit === undefined ? {} : { limit }),
    ...(remaining === undefined ? {} : { remaining }),
  } };
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function dollars(value: unknown): number | undefined {
  return typeof value === "string" ? finiteNumber(Number(value.replace(/^\$/, "").replaceAll(",", "").trim())) : undefined;
}

/** A refusal sent inside HTTP 200, in the OpenAI-compatible error shape. */
function refusalKind(answer: unknown): BridgeErrorKind | undefined {
  if (!isRecord(answer)) return undefined;
  const error = answer["error"];
  if (error === undefined || error === null || error === false) return undefined;
  const type = isRecord(error) && typeof error["type"] === "string" ? error["type"] : "";
  const code = isRecord(error) && typeof error["code"] === "string" ? error["code"] : "";
  if (type === "rate_limit_error" || code === "rate_limit_exceeded") return "rateLimited";
  if (type === "permission_error" || code === "insufficient_quota") return "permissionDenied";
  if (type === "authentication_error" || code === "invalid_api_key") return "authRequired";
  // A named error the login does not know is the service's own trouble, not the key's.
  if (type !== "" || code !== "") return "upstreamError";
  return "authRequired";
}

const reader: UpstreamReader = {
  id: syntheticUsageProvider.id,
  async fetchUsage(params, context) {
    let answer: unknown;
    const report = await syntheticUsageProvider.fetchUsage(params, {
      ...context,
      fetch: async (target, init) => {
        const response = await context.fetch(target, init);
        if (response.ok) answer = await response.clone().json().catch(() => undefined);
        return response;
      },
    });
    const plan = report?.limits ?? [], earlier = earlierLimits(answer);
    const limits = [
      ...earlier.filter(({ id }) => plan.every((limit) => limit.id !== id)),
      // The plan names only a share; the amounts beside it say more, and the share stays when they have none.
      ...plan.map((limit) => {
        const beside = earlier.find(({ id, amount }) => id === limit.id && amount.limit !== undefined);
        return beside === undefined ? limit : { ...limit, amount: { ...limit.amount, ...beside.amount } };
      }),
    ];
    return limits.length === 0 ? null : { limits };
  },
};

export const syntheticConnector: ConnectorModule = {
  providerId: PROVIDER_ID,
  connectorVersion: CONNECTOR_VERSION,
  async fetchUsage({ request, fetcher, nowMs }) {
    return await fetchUpstreamUsage({
      reader,
      request,
      fetcher,
      nowMs,
      connectorVersion: CONNECTOR_VERSION,
      sourceKind: "firstPartyApi",
      endpointLabel: "Synthetic quotas",
      limitCall: (url) => ({
        limit: url,
        answerFields: ["planWeeklyLimit", "rollingFiveHourLimit", "weeklyTokenLimit"],
      }),
    });
  },
};

export async function loginSynthetic(
  method: AuthMethod,
  inputs: LoginInputs,
  events: AuthEvents,
  signal: AbortSignal,
  deps: SyntheticLoginDeps = {},
): Promise<LoginResult> {
  if (signal.aborted) {
    throw cancelled();
  }
  if (method !== "apiKey") {
    throw new BridgeError("invalidRequest", "Synthetic supports API-key login only");
  }

  events.onEvent({ type: "openUrl", url: DASHBOARD_URL });
  events.onEvent({ type: "pasteHint", detail: PASTE_HINT });
  if (signal.aborted) {
    throw cancelled();
  }

  const secret = inputs.apiKey?.trim() ?? "";
  if (secret === "") {
    throw new BridgeError("invalidRequest", "Synthetic API key is required");
  }

  events.onEvent({ type: "waiting", detail: "API 키를 확인하는 중…" });
  try {
    // OMP `validateApiKeyAgainstModelsEndpoint`: GET models, Bearer, 15s timeout.
    const validation = await callProviderHttp({
      call: {
        url: MODELS_URL,
        method: "GET",
        headers: { Authorization: `Bearer ${secret}` },
      },
      fetcher: deps.fetcher ?? platformFetch,
      signal: AbortSignal.any([signal, AbortSignal.timeout(VALIDATION_TIMEOUT_MS)]),
      endpointLabel: "Synthetic models",
    });
    const refusal = refusalKind(await validation.json());
    if (refusal !== undefined) {
      throw new BridgeError(refusal, "Synthetic 키 확인이 거부되었습니다.");
    }
  } catch (error) {
    if (signal.aborted) {
      throw cancelled();
    }
    throw error;
  }

  return { credential: { kind: "apiKey", secret } };
}

export const syntheticAuth: AuthModule = {
  providerId: PROVIDER_ID,
  methods: ["apiKey"],
  login: loginSynthetic,
};

function cancelled(): BridgeError {
  return new BridgeError("timeout", "Synthetic login was cancelled");
}

export const providerDefinition: ProviderDefinition = {
  id: "synthetic",
  displayName: "Synthetic",
  supportTier: "conditional",
  connectorTransport: "builtin-synthetic",
  authMethods: ["apiKey"],
  credentialKinds: ["apiKey"],
  productKind: "quota",
  sourceKind: "firstPartyApi",
  authorizationBasis: "apiKey",
  declaredUnit: "unknown",
  declaredWindows: ["5h","7d"],
  pollingPolicy: "notPolled",
  loginFields: [],
  ompDerived: true,
};
