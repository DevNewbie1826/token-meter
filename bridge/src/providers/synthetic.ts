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
import { syntheticUsageProvider } from "#upstream/usage/synthetic";
import type { ProviderDefinition } from "./definition";
import type { AuthEvents, AuthMethod, AuthModule, ConnectorModule, LoginInputs, LoginResult } from "../dispatch";
import { callProviderHttp, type Fetcher } from "../connectors/provider-http";
import { BridgeError } from "../protocol";

const PROVIDER_ID = "synthetic";
const CONNECTOR_VERSION = "synthetic-1";
const MODELS_URL = "https://api.synthetic.new/openai/v1/models";
const DASHBOARD_URL = "https://dev.synthetic.new/docs/api/overview";
const PASTE_HINT = "Copy your API key from the Synthetic dashboard";
/** OMP `VALIDATION_TIMEOUT_MS` in packages/ai/src/registry/api-key-validation.ts. */
const VALIDATION_TIMEOUT_MS = 15_000;

const platformFetch: Fetcher = (url, init) => fetch(url, init);

export type SyntheticLoginDeps = {
  readonly fetcher?: Fetcher;
};

export const syntheticConnector: ConnectorModule = {
  providerId: PROVIDER_ID,
  connectorVersion: CONNECTOR_VERSION,
  async fetchUsage({ request, fetcher, nowMs }) {
    return await fetchUpstreamUsage({
      reader: syntheticUsageProvider,
      request,
      fetcher,
      nowMs,
      connectorVersion: CONNECTOR_VERSION,
      sourceKind: "firstPartyApi",
      endpointLabel: "Synthetic quotas",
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

  events.onEvent({ type: "waiting", detail: "Validating API key..." });
  try {
    // OMP `validateApiKeyAgainstModelsEndpoint`: GET models, Bearer, 15s timeout.
    await callProviderHttp({
      call: {
        url: MODELS_URL,
        method: "GET",
        headers: { Authorization: `Bearer ${secret}` },
      },
      fetcher: deps.fetcher ?? platformFetch,
      signal: AbortSignal.any([signal, AbortSignal.timeout(VALIDATION_TIMEOUT_MS)]),
      endpointLabel: "Synthetic models",
      extraSecrets: [secret],
    });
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
