/** App-owned TheFarmer API-key adapter; not an OMP provider.
 * Both auth validation and quota reads use GET /v1/quota with x-api-key.
 * The service reports the remaining percentage; each row exposes the used
 * fraction the app displays (remaining 37 -> 0.63 used).
 */
import type { ProviderDefinition } from "./definition";
import type { AuthEvents, AuthMethod, AuthModule, ConnectorModule, LoginInputs, LoginResult } from "../dispatch";
import { callProviderHttp, type Fetcher } from "../connectors/provider-http";
import { periodOf } from "../connectors/period";
import { BridgeError, PROTOCOL_VERSION, isRecord, severityForFraction } from "../protocol";
import type { UsageWindow } from "../protocol";

const QUOTA_URL = "https://api.thefarmer.dev/v1/quota";
const CONNECTOR_VERSION = "thefarmer-1";
const REQUEST_TIMEOUT_MS = 15000;
const platformFetch: Fetcher = (url, init) => fetch(url, init);
const ZONED_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

export const thefarmerConnector: ConnectorModule = {
  providerId: "thefarmer",
  connectorVersion: CONNECTOR_VERSION,
  async fetchUsage({ request, fetcher, nowMs }) {
    if (request.providerId !== "thefarmer") {
      throw new BridgeError("invalidProvider", "TheFarmer connector only serves TheFarmer");
    }
    const credential = request.credential;
    if (credential === undefined) {
      throw new BridgeError("missingCredential", "TheFarmer usage requires an API key");
    }
    switch (credential.kind) {
      case "apiKey": break;
      case "bearer": case "oauth": case "none":
        throw new BridgeError("missingCredential", "TheFarmer usage requires an API-key credential");
      default: throw new BridgeError("internalError", credential satisfies never);
    }
    if (request.deadlineAtMs <= nowMs) {
      throw new BridgeError("timeout", "TheFarmer usage deadline has expired");
    }
    const signal = AbortSignal.timeout(Math.min(REQUEST_TIMEOUT_MS, request.deadlineAtMs - nowMs));
    const windows = await readTheFarmerWindows(credential.secret, fetcher, signal);
    if (windows.length === 0) {
      throw new BridgeError("noData", "TheFarmer quota contains no farms");
    }
    return {
      schemaVersion: PROTOCOL_VERSION, requestId: request.requestId,
      providerId: request.providerId, connectorId: request.connectorId, accountRef: request.accountRef,
      status: "ok", completedAtMs: nowMs,
      report: { productKind: "quota", sourceKind: "firstPartyApi", fetchedAtMs: nowMs,
        connectorVersion: CONNECTOR_VERSION, windows },
    };
  },
};

export type TheFarmerLoginDeps = { readonly fetcher?: Fetcher };

export async function loginTheFarmer(
  method: AuthMethod, inputs: LoginInputs, events: AuthEvents, signal: AbortSignal,
  deps: TheFarmerLoginDeps = {},
): Promise<LoginResult> {
  switch (method) {
    case "apiKey": break;
    case "browser": case "device":
      throw new BridgeError("invalidRequest", "TheFarmer supports API-key login only");
    default: throw new BridgeError("internalError", method satisfies never);
  }
  const secret = inputs.apiKey?.trim() ?? "";
  if (secret === "") {
    throw new BridgeError("invalidRequest", "TheFarmer API key is required");
  }
  events.onEvent({ type: "waiting", detail: "Validating TheFarmer API key...", step: "apiKeyValidation" });
  await readTheFarmerWindows(secret, deps.fetcher ?? platformFetch,
    AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]));
  return { credential: { kind: "apiKey", secret } };
}

export const thefarmerAuth: AuthModule = {
  providerId: "thefarmer", methods: ["apiKey"], login: loginTheFarmer,
};

/** One HTTP/parser boundary for both callers, including body-read cancellation. */
async function readTheFarmerWindows(secret: string, fetcher: Fetcher, signal: AbortSignal): Promise<readonly UsageWindow[]> {
  const cancelled = new BridgeError("timeout", "TheFarmer request was cancelled or timed out");
  if (signal.aborted) throw cancelled;
  const aborted = Promise.withResolvers<never>();
  const onAbort = (): void => aborted.reject(cancelled);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const response = await Promise.race([aborted.promise, callProviderHttp({
      call: { url: QUOTA_URL, method: "GET", headers: { "x-api-key": secret } },
      fetcher, signal, endpointLabel: "TheFarmer quota endpoint",
    })]);
    const payload = await Promise.race([aborted.promise, response.json()]);
    return parseTheFarmerWindows(payload);
  } catch (error) {
    if (signal.aborted) throw cancelled;
    throw error;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function parseZonedTimestamp(value: unknown): number | undefined {
  if (typeof value !== "string" || !ZONED_TIMESTAMP.test(value)) return undefined;
  const date = value.slice(0, 10);
  const calendarMs = Date.parse(`${date}T00:00:00Z`);
  const timestampMs = Date.parse(value);
  if (!Number.isFinite(calendarMs) || !Number.isFinite(timestampMs)
    || new Date(calendarMs).toISOString().slice(0, 10) !== date) return undefined;
  return timestampMs;
}

/** Remaining percent in [0, 100] from the service becomes the used fraction. */
function usedFraction(source: unknown): number | undefined {
  if (!isRecord(source)) return undefined;
  const remaining = source["remaining_percent"];
  if (typeof remaining !== "number" || !Number.isFinite(remaining) || remaining < 0 || remaining > 100) return undefined;
  return (100 - remaining) / 100;
}

/** Match the bridge's dependency-free boundary parsers, returning only typed
 * wire windows. What cannot be read stays visible as the shared unread row;
 * only an answer without a list of farms fails as a whole.
 */
function parseTheFarmerWindows(payload: unknown): readonly UsageWindow[] {
  if (!isRecord(payload) || !Array.isArray(payload["farms"])) {
    throw new BridgeError("malformedPayload", "TheFarmer quota requires a farms array");
  }
  const windows: UsageWindow[] = [];
  const occurrences = new Map<string, number>();
  let unread = 0;
  const pushRow = (farmId: string, windowKey: "5h" | "weekly", label: string, source: unknown): void => {
    const fraction = usedFraction(source);
    if (fraction === undefined) {
      unread += 1;
      windows.push({ id: `unread:${unread}`, unit: "unknown", severity: "unknown" });
      return;
    }
    // The farm's 5-hour share has no reset field of its own: best_seat_resets_at
    // is the best seat's reset, not the aggregate remaining_percent's reset.
    const reset = windowKey === "weekly" && isRecord(source) ? parseZonedTimestamp(source["next_reset_at"]) : undefined;
    const period = periodOf({ label, window: { id: windowKey === "5h" ? "5h" : "7d" } });
    windows.push({ id: `${farmId}:${windowKey}`, ...(period.label === undefined ? {} : { label: period.label }),
      ...(period.windowSeconds === undefined ? {} : { windowSeconds: period.windowSeconds }), unit: "percent",
      resolvedFraction: fraction, severity: severityForFraction(fraction),
      ...(reset === undefined ? {} : { resetsAtMs: reset }),
    });
  };
  for (const rawFarm of payload["farms"]) {
    const farm = isRecord(rawFarm) ? rawFarm["farm"] : undefined;
    if (!isRecord(rawFarm) || typeof farm !== "string" || farm.trim() === "" || !farm.isWellFormed()) {
      // Without a name neither of its two limits can be shown; the other farms can.
      pushRow("", "5h", "", undefined);
      pushRow("", "weekly", "", undefined);
      continue;
    }
    const encoded = encodeURIComponent(farm);
    const occurrence = (occurrences.get(encoded) ?? 0) + 1;
    occurrences.set(encoded, occurrence);
    const farmId = occurrence === 1 ? `thefarmer:${encoded}` : `thefarmer:${encoded}:${occurrence}`;
    const label = occurrence === 1 ? farm : `${farm} (${occurrence})`;
    pushRow(farmId, "5h", label, rawFarm["five_hour"]);
    pushRow(farmId, "weekly", label, rawFarm["weekly"]);
  }
  return windows;
}

export const providerDefinition: ProviderDefinition = {
  id: "thefarmer",
  displayName: "TheFarmer",
  supportTier: "bestEffort",
  connectorTransport: "builtin-thefarmer",
  authMethods: ["apiKey"],
  credentialKinds: ["apiKey"],
  productKind: "quota",
  sourceKind: "firstPartyApi",
  authorizationBasis: "apiKey",
  declaredUnit: "percent",
  declaredWindows: ["5h", "weekly"],
  pollingPolicy: "notPolled",
  loginFields: [],
  ompDerived: false,
};
