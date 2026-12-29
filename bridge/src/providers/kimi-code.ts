/**
 * Kimi Code provider module: device-flow login and token refresh stay ours
 * (hand-ported from the pinned oh-my-pi checkout, packages/ai/src/registry/
 * oauth/kimi.ts), while the quota reader is the unchanged upstream copy at
 * bridge/upstream/copies/packages/ai/src/usage/kimi.ts, called through the one
 * shared connection in src/connectors/upstream.ts.
 *
 * Kept from the OMP sources for login and refresh:
 * - Auth: RFC 8628 device flow against https://auth.kimi.com/api/oauth/
 *   device_authorization + /token with client id
 *   17e5f671-d194-4dfb-9706-5516cb48c098 (verbatim), form-urlencoded bodies,
 *   the pinned KimiCLI version + X-Msh-* install headers (platform kimi_cli, version,
 *   device name/model/os-version, install device id), the 15-min/5-s device
 *   flow defaults, and the 5-minute OAUTH_EXPIRY_SKEW_MS applied when minting
 *   absolute expiries. Account id is parsed from the access-token JWT
 *   (user_id || sub) and stored as identity/accountLabel.
 * - Refresh: POST /api/oauth/token with grant_type=refresh_token +
 *   refresh_token + client_id, refresh_token falling back to the previous one,
 *   access_token/expires_in required.
 *
 * Usage: the upstream copy owns the request, headers and normalization. The
 * shared connection pins the usage base URL to https://api.kimi.com/coding/v1
 * (so KIMI_CODE_BASE_URL cannot redirect the bearer), passes the credential
 * account id and maps upstream failures to typed BridgeErrors. Rotation stays
 * ours: rotate before the first call when expiresAtMs is missing/within 60s
 * (and refresh material exists), rotate once and retry once on a mid-flow
 * 401, and return the rotated bundle on success or failure so a renewed token
 * is never dropped.
 */

import type { ProviderDefinition } from "./definition";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import pin from "../../upstream/pin.json" with { type: "json" };
import { DeviceFlowCancelledError, DeviceFlowFailedError, runDeviceAuthorizationFlow } from "../auth/device";
import type { FetchLike } from "../auth/device";
import { durableRotation, rethrowWithRefreshedCredential } from "../auth/refresh";
import { fetchUpstreamUsage } from "../connectors/upstream";
import { callProviderHttp } from "../connectors/provider-http";
import type { Fetcher } from "../connectors/provider-http";
import type { AuthEvents, AuthMethod, AuthModule, ConnectorModule, LoginInputs, LoginResult } from "../dispatch";
import { BridgeError, PROTOCOL_VERSION, isRecord } from "../protocol";
import type {
  BridgeCredential,
  BridgeRequest,
  BridgeSuccessResponse,
  OAuthCredential,
} from "../protocol";
import type { UpstreamReader } from "#upstream/usage";
import { kimiUsageProvider } from "#upstream/usage/kimi";

const PROVIDER_ID = "kimi-code";
const CONNECTOR_VERSION = "kimi-code-1";

/** Fixed Kimi Code OAuth client id, verbatim from the pinned OMP registry/oauth/kimi.ts. */
const CLIENT_ID = "17e5f671-d194-4dfb-9706-5516cb48c098";
/** OMP packages/ai/package.json version at the pinned release (login/refresh KimiCLI UA + X-Msh-Version). */
const KIMI_CLI_VERSION: string = pin.version;
const DEVICE_AUTHORIZATION_URL = "https://auth.kimi.com/api/oauth/device_authorization";
const TOKEN_URL = "https://auth.kimi.com/api/oauth/token";
/** Allowed usage base URL (the projection appends "usages"). */
const DEFAULT_BASE_URL = "https://api.kimi.com/coding/v1";
const USAGE_URL = `${DEFAULT_BASE_URL}/usages`;
const ENDPOINT_LABEL = "Kimi usage endpoint";
/** OMP OAUTH_EXPIRY_SKEW_MS: mint absolute expiries five minutes early. */
const OAUTH_EXPIRY_SKEW_MS = 5 * 60 * 1000;
/** Bridge wire contract: pre-rotate when expiry is missing or within 60s. */
const ROTATION_THRESHOLD_MS = 60 * 1000;

// ---------------------------------------------------------------------------
// Kimi install headers (OMP registry/oauth/kimi.ts getKimiCommonHeaders)
// ---------------------------------------------------------------------------

const DEVICE_ID_FILENAME = "kimi-device-id";

/**
 * OMP resolves the agent dir through its DirResolver (PI_CODING_AGENT_DIR
 * override, ~/.omp/agent default; XDG variants only apply after a config
 * migration). Only the override + default are ported.
 */
function resolveAgentDir(): string {
  const override = process.env["PI_CODING_AGENT_DIR"]?.trim();
  if (override !== undefined && override !== "") {
    return override;
  }
  return path.join(os.homedir(), ".omp", "agent");
}

let deviceIdCache: string | undefined;

/**
 * Install device id, ported from OMP getDeviceId: read
 * <agentDir>/kimi-device-id, else mint a hyphenless UUID and persist it
 * best-effort (0o600). A missing/unwritable agent dir falls back to a
 * per-process ephemeral id and must never break header construction.
 */
function getDeviceId(): string {
  if (deviceIdCache !== undefined) {
    return deviceIdCache;
  }
  const deviceIdPath = path.join(resolveAgentDir(), DEVICE_ID_FILENAME);
  try {
    const existing = fs.readFileSync(deviceIdPath, "utf-8").trim();
    if (existing !== "") {
      deviceIdCache = existing;
      return existing;
    }
  } catch {
    // Unreadable device-id file: regenerate below.
  }

  const deviceId = crypto.randomUUID().replace(/-/g, "");
  try {
    fs.mkdirSync(path.dirname(deviceIdPath), { recursive: true });
    fs.writeFileSync(deviceIdPath, `${deviceId}\n`, { mode: 0o600 });
  } catch {
    // Persist failure -> ephemeral id for this process.
  }
  deviceIdCache = deviceId;
  return deviceId;
}

/** OMP sanitizeHeaderValue: printable ASCII only, trimmed, with fallback. */
function sanitizeHeaderValue(value: string, fallback = ""): string {
  const sanitized = value.replace(/[^\x20-\x7E]/g, "").trim();
  return sanitized !== "" ? sanitized : fallback;
}

/** OMP formatDeviceModel/getDeviceModel. */
function formatDeviceModel(system: string, release: string, arch: string): string {
  return [system, release, arch].filter(Boolean).join(" ").trim();
}

function getDeviceModel(): string {
  const platform = os.platform();
  const release = os.release();
  const arch = os.arch();
  if (platform === "darwin") return formatDeviceModel("macOS", release, arch);
  if (platform === "win32") return formatDeviceModel("Windows", release, arch);
  const label = platform === "linux" ? "Linux" : platform;
  return formatDeviceModel(label, release, arch);
}

let kimiHeadersCache: Readonly<Record<string, string>> | undefined;

/** X-Msh-* install headers + KimiCLI User-Agent, memoized per process. */
export function getKimiCommonHeaders(): Readonly<Record<string, string>> {
  if (kimiHeadersCache === undefined) {
    kimiHeadersCache = Object.freeze({
      "User-Agent": `KimiCLI/${KIMI_CLI_VERSION}`,
      "X-Msh-Platform": "kimi_cli",
      "X-Msh-Version": KIMI_CLI_VERSION,
      "X-Msh-Device-Name": sanitizeHeaderValue(os.hostname(), "unknown"),
      "X-Msh-Device-Model": sanitizeHeaderValue(getDeviceModel(), "unknown"),
      "X-Msh-Os-Version": sanitizeHeaderValue(os.version(), "unknown"),
      "X-Msh-Device-Id": sanitizeHeaderValue(getDeviceId(), "unknown"),
    });
  }
  return kimiHeadersCache;
}

// ---------------------------------------------------------------------------
// Token helpers (OMP registry/oauth/kimi.ts parseTokenPayload)
// ---------------------------------------------------------------------------

/**
 * Account id from the access-token JWT payload (user_id || sub, trimmed).
 * Opaque access tokens remain valid credentials without account metadata.
 */
function parseJwtAccountId(accessToken: string): string | undefined {
  const parts = accessToken.split(".");
  const payloadPart = parts.length === 3 ? parts[1] : undefined;
  if (payloadPart === undefined) {
    return undefined;
  }
  try {
    const decoded: unknown = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8"));
    if (!isRecord(decoded)) {
      return undefined;
    }
    const userId = typeof decoded["user_id"] === "string" ? decoded["user_id"].trim() : "";
    const subject = typeof decoded["sub"] === "string" ? decoded["sub"].trim() : "";
    return userId !== "" ? userId : subject !== "" ? subject : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Usage connector (unchanged upstream reader through the shared connection)
// ---------------------------------------------------------------------------

const platformFetch: Fetcher = (url, init) => fetch(url, init);

function requestDeadlineSignal(request: BridgeRequest, nowMs: number): AbortSignal {
  return AbortSignal.timeout(Math.max(1, request.deadlineAtMs - nowMs));
}

function hasRefreshMaterial(oauth: OAuthCredential["oauth"]): boolean {
  return oauth.refresh !== undefined && oauth.refreshEndpoint !== undefined;
}

function needsPreRotation(oauth: OAuthCredential["oauth"], nowMs: number): boolean {
  return (
    (oauth.expiresAtMs === undefined || oauth.expiresAtMs <= nowMs + ROTATION_THRESHOLD_MS) &&
    hasRefreshMaterial(oauth)
  );
}

/**
 * Rotate the OAuth token via OMP refreshKimiToken's request shape:
 * form-urlencoded grant_type=refresh_token + refresh_token + client_id, with
 * refresh_token falling back to the previous one and the 5-minute skew on the
 * new absolute expiry.
 */
async function exchangeKimiToken(input: {
  readonly credential: OAuthCredential;
  readonly fetcher: Fetcher;
  readonly signal: AbortSignal;
  readonly nowMs: number;
}): Promise<OAuthCredential> {
  const oauth = input.credential.oauth;
  const refreshToken = oauth.refresh;
  const refreshEndpoint = oauth.refreshEndpoint;
  if (refreshToken === undefined || refreshEndpoint === undefined) {
    throw new BridgeError("authRequired", "Kimi token refresh requires a refresh token and refresh endpoint");
  }
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: CLIENT_ID,
  });
  const response = await callProviderHttp({
    call: {
      url: refreshEndpoint,
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        ...getKimiCommonHeaders(),
      },
      body: body.toString(),
    },
    fetcher: input.fetcher,
    signal: input.signal,
    endpointLabel: "Kimi token refresh",
  });

  const payload = await response.json();
  if (!isRecord(payload)) {
    throw new BridgeError("malformedPayload", "Kimi token refresh returned a non-object body");
  }
  const access = typeof payload["access_token"] === "string" ? payload["access_token"] : "";
  if (access === "") {
    throw new BridgeError("authRequired", "Kimi token response missing access token");
  }
  const expiresIn = payload["expires_in"];
  if (typeof expiresIn !== "number" || !Number.isFinite(expiresIn)) {
    throw new BridgeError("authRequired", "Kimi token response missing expires_in");
  }
  // OMP parseTokenPayload: payload refresh wins, previous one is the fallback.
  const refresh = typeof payload["refresh_token"] === "string" ? payload["refresh_token"] : refreshToken;
  if (refresh === "") {
    throw new BridgeError("authRequired", "Kimi token response missing refresh token");
  }
  const accountId = parseJwtAccountId(access) ?? oauth.identity?.["accountId"];

  return {
    kind: "oauth",
    secret: access,
    oauth: {
      access,
      refresh,
      expiresAtMs: input.nowMs + expiresIn * 1000 - OAUTH_EXPIRY_SKEW_MS,
      refreshEndpoint,
      clientId: oauth.clientId ?? CLIENT_ID,
      ...(accountId !== undefined ? { identity: { accountId } } : {}),
    },
  };
}

const rotateKimiToken = durableRotation(exchangeKimiToken);

/** Stands for a limit that the service does not name. The reader needs one; it is taken out of the row again. */
const NO_LIMIT = Number.MAX_SAFE_INTEGER;

const FIVE_HOUR_LIMIT_USED_UP =
  /^Usage limit reached for 5 hour\. Your limit will reset at (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})$/;

/** The code 1308 reset time carries no zone; the documents state the 1308 wording without a zone, and UTC+8 is a conclusion from oh-my-pi issues 11014/19408. */
const RESET_TIME_OFFSET_MS = 8 * 60 * 60 * 1000;

function parseResetTime(day: string, time: string): number | undefined {
  const resetTime = Date.parse(`${day}T${time}+08:00`);
  if (Number.isNaN(resetTime)) return undefined;
  // Date.parse may turn 31 February into March; the date must read back as written in UTC+8.
  const readBack = new Date(resetTime + RESET_TIME_OFFSET_MS).toISOString().slice(0, 19).replace("T", " ");
  return readBack === `${day} ${time}` ? resetTime : undefined;
}

/**
 * Kimi refuses the usage request itself with 429 and code 1308 once the
 * five-hour limit is used up, and names the reset without a zone. The
 * documents state the 1308 wording without a zone; UTC+8 is a conclusion
 * from oh-my-pi issues 11014/19408. The upstream reader gives up on every
 * 429, so this one answer is handed to it in the form of its usual one: the
 * person sees a used-up limit and when it comes back.
 */
function withUsedUpLimit(fetcher: Fetcher): Fetcher {
  return async (url, init) => {
    const response = await fetcher(url, init);
    if (response.status !== 429) return response;
    const answer: unknown = await response.clone().json().catch(() => undefined);
    if (!isRecord(answer) || answer["code"] !== "1308" || typeof answer["message"] !== "string") return response;
    const [, day, time] = FIVE_HOUR_LIMIT_USED_UP.exec(answer["message"]) ?? [];
    const resetTime = day !== undefined && time !== undefined ? parseResetTime(day, time) : undefined;
    if (resetTime === undefined) return response;
    return Response.json({
      limits: [{ window: { duration: 5, timeUnit: "HOUR" }, detail: { used: NO_LIMIT, limit: NO_LIMIT, resetTime } }],
    });
  };
}

function isAmount(value: unknown): boolean {
  return (typeof value === "number" || (typeof value === "string" && value.trim() !== "")) && Number.isFinite(Number(value));
}

function withLimit(quota: unknown): unknown {
  if (!isRecord(quota)) return quota;
  if (isRecord(quota["detail"])) return { ...quota, detail: withLimit(quota["detail"]) };
  const onlyLeft = isAmount(quota["remaining"]) && !isAmount(quota["limit"]) && !isAmount(quota["used"]);
  return onlyLeft ? { ...quota, limit: NO_LIMIT } : quota;
}

/** An account metered by the month still gets a weekly quota that never moves: whole, and without a "used" field. */
function isUnmeteredWeek(usage: unknown, usages: unknown): boolean {
  return isRecord(usage) && usage["used"] === undefined && isAmount(usage["remaining"]) &&
    Number(usage["remaining"]) === Number(usage["limit"]) &&
    isRecord(usages) && isRecord(usages["limit_month_total"]);
}

const reader: UpstreamReader = {
  id: kimiUsageProvider.id,
  async fetchUsage(params, context) {
    const report = await kimiUsageProvider.fetchUsage(params, {
      ...context,
      fetch: async (target, init) => {
        const response = await context.fetch(target, init);
        const answer: unknown = response.ok ? await response.clone().json().catch(() => undefined) : undefined;
        if (!isRecord(answer)) return response;
        const { usage, totalQuota, limits, usages } = answer;
        return Response.json({
          ...answer,
          usage: isUnmeteredWeek(usage, usages) ? undefined : withLimit(usage),
          totalQuota: withLimit(totalQuota),
          limits: Array.isArray(limits) ? limits.map(withLimit) : limits,
        });
      },
    });
    return report && {
      limits: report.limits.flatMap((limit) => {
        const { unit, used, limit: cap, remaining } = limit.amount;
        if (cap !== NO_LIMIT) return [limit];
        if (used === NO_LIMIT) return [{ ...limit, amount: { unit, usedFraction: 1 } }];
        // What is left could not be read: nothing to show.
        return remaining === undefined ? [] : [{ ...limit, amount: { unit, remaining } }];
      }),
    };
  },
};

async function readKimiUsage(input: {
  readonly request: BridgeRequest;
  readonly fetcher: Fetcher;
  readonly nowMs: number;
  readonly signal?: AbortSignal;
}): Promise<BridgeSuccessResponse> {
  const { credential } = input.request;
  const accountId = credential?.kind === "oauth"
    ? credential.oauth.identity?.["accountId"]
    : undefined;
  return await fetchUpstreamUsage({
    reader,
    request: input.request,
    fetcher: withUsedUpLimit(input.fetcher),
    nowMs: input.nowMs,
    connectorVersion: CONNECTOR_VERSION,
    sourceKind: "firstPartyApi",
    endpointLabel: ENDPOINT_LABEL,
    baseUrl: DEFAULT_BASE_URL,
    limitCall: (url) => ({ limit: url, answerFields: ["usage", "totalQuota", "limits", "usages"] }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    ...(accountId !== undefined && accountId !== "" ? { credentialFields: { accountId } } : {}),
  });
}

export const kimiCodeConnector: ConnectorModule = {
  providerId: PROVIDER_ID,
  connectorVersion: CONNECTOR_VERSION,
  async fetchUsage({ request, fetcher, nowMs }): Promise<BridgeSuccessResponse> {
    const credential = request.credential;
    if (credential !== undefined && credential.kind !== "none" && credential.kind !== "oauth" && credential.kind !== "apiKey") {
      throw new BridgeError("invalidRequest", 'kimi-code usage requires an "oauth" or "apiKey" credential');
    }
    if (credential === undefined || credential.kind === "none") {
      // The shared connection reports the missing credential.
      return await readKimiUsage({ request, fetcher, nowMs });
    }

    const signal = requestDeadlineSignal(request, nowMs);
    let active: BridgeCredential = credential;
    let refreshedCredential: BridgeCredential | undefined;
    const withRefreshed = (response: BridgeSuccessResponse): BridgeSuccessResponse =>
      refreshedCredential === undefined ? response : { ...response, refreshedCredential };

    try {
      if (active.kind === "oauth" && needsPreRotation(active.oauth, nowMs)) {
        active = await rotateKimiToken({ credential: active, fetcher, signal, nowMs });
        refreshedCredential = active;
      }

      try {
        return withRefreshed(await readKimiUsage({ request: { ...request, credential: active }, fetcher, nowMs, signal }));
      } catch (error) {
        const retryWithRotation =
          active.kind === "oauth"
          && error instanceof BridgeError
          && error.kind === "authRequired"
          && refreshedCredential === undefined
          && hasRefreshMaterial(active.oauth);
        if (!retryWithRotation) {
          throw error;
        }
        if (active.kind !== "oauth") {
          throw error;
        }
        // 401 mid-flow: rotate once, retry the usage call once.
        active = await rotateKimiToken({ credential: active, fetcher, signal, nowMs });
        refreshedCredential = active;
        return withRefreshed(await readKimiUsage({ request: { ...request, credential: active }, fetcher, nowMs, signal }));
      }
    } catch (error) {
      // Rotation durability: Kimi's refresh grant burns the old refresh
      // token, so a rotated bundle must reach the caller even when the
      // retried usage work fails.
      throw rethrowWithRefreshedCredential(error, refreshedCredential);
    }
  },
};

// ---------------------------------------------------------------------------
// Auth module (OMP registry/oauth/kimi.ts loginKimi via the shared engine)
// ---------------------------------------------------------------------------

function cancelled(): BridgeError {
  return new BridgeError("timeout", "Kimi Code login was cancelled");
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

function remapLoginError(error: unknown, signal: AbortSignal): never {
  if (error instanceof BridgeError) {
    if (error.kind === "timeout" && signal.aborted) {
      throw cancelled();
    }
    throw error;
  }
  if (error instanceof DeviceFlowCancelledError || isAbortError(error)) {
    throw cancelled();
  }
  if (error instanceof DeviceFlowFailedError) {
    const kind = error.message.includes("timed out") ? "timeout" : "authRequired";
    throw new BridgeError(kind, error.message);
  }
  throw error;
}

/**
 * The shared device-flow engine posts form bodies without provider headers
 * (see auth/device.ts); Kimi requires the X-Msh-* install headers on every
 * call, so the injected fetcher merges them in.
 */
function withKimiHeaders(fetcher: Fetcher): FetchLike {
  return (input, init) => {
    const mergedHeaders: Record<string, string> = {
      // The engine always passes a plain header record.
      ...(init?.headers as Record<string, string> | undefined),
      ...getKimiCommonHeaders(),
    };
    return fetcher(input as string, { ...init, headers: mergedHeaders });
  };
}

/** The key is good when the usage address accepts it, with or without a plan. */
async function validateKimiApiKey(apiKey: string, fetcher: Fetcher, signal: AbortSignal): Promise<void> {
  const response = await callProviderHttp({
    call: {
      url: USAGE_URL,
      method: "GET",
      headers: { ...getKimiCommonHeaders(), Authorization: `Bearer ${apiKey}` },
    },
    fetcher: withUsedUpLimit(fetcher),
    signal,
    endpointLabel: ENDPOINT_LABEL,
  });
  await response.json();
}

export type KimiCodeLoginDeps = {
  readonly fetcher?: Fetcher;
  /** Injectable clock; forwarded to the device-flow engine for deterministic expiry. */
  readonly now?: () => number;
  /** Injectable sleep; forwarded to the device-flow engine for deterministic polling tests. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

/**
 * Device-authorization login against auth.kimi.com. Emits openUrl
 * (verification_uri_complete), code (user_code) and waiting events from the
 * shared engine, then stores access/refresh/expiry (with the 5-minute skew)
 * plus the JWT-derived account id.
 */
export async function loginKimiCode(
  method: AuthMethod,
  inputs: LoginInputs,
  events: AuthEvents,
  signal: AbortSignal,
  deps: KimiCodeLoginDeps = {},
): Promise<LoginResult> {
  if (signal.aborted) {
    throw cancelled();
  }
  if (method === "apiKey") {
    let rawAPIKey = inputs.apiKey;
    if (rawAPIKey === undefined) {
      const requestInput = events.requestInput;
      if (requestInput === undefined) {
        throw new BridgeError("missingCredential", "Kimi Code API key is required");
      }
      rawAPIKey = await requestInput(
        {
          prompt: "Kimi Code API 키를 입력하세요.",
          inputKind: "text",
          sensitive: true,
        },
        signal,
      );
    }
    const apiKey = rawAPIKey.trim();
    if (apiKey === "") {
      throw new BridgeError("missingCredential", "Kimi Code API key is required");
    }
    await validateKimiApiKey(apiKey, deps.fetcher ?? platformFetch, signal);
    return {
      credential: { kind: "apiKey", secret: apiKey },
      accountLabel: "Kimi Code API key",
    };
  }
  if (method !== "device") {
    throw new BridgeError("invalidRequest", `kimi-code does not support auth method "${method}"`);
  }
  try {
    const tokens = await runDeviceAuthorizationFlow(
      {
        deviceAuthorizationUrl: DEVICE_AUTHORIZATION_URL,
        tokenUrl: TOKEN_URL,
        clientId: CLIENT_ID,
      },
      {
        fetchImpl: withKimiHeaders(deps.fetcher ?? platformFetch),
        signal,
        events,
        ...(deps.now !== undefined ? { now: deps.now } : {}),
        ...(deps.sleep !== undefined ? { sleep: deps.sleep } : {}),
      },
    );

    const accountId = parseJwtAccountId(tokens.access);
    const credential: BridgeCredential = {
      kind: "oauth",
      secret: tokens.access,
      oauth: {
        access: tokens.access,
        ...(tokens.refresh !== undefined && tokens.refresh !== "" ? { refresh: tokens.refresh } : {}),
        ...(tokens.expiresAtMs !== undefined ? { expiresAtMs: tokens.expiresAtMs } : {}),
        refreshEndpoint: TOKEN_URL,
        clientId: CLIENT_ID,
        ...(accountId !== undefined ? { identity: { accountId } } : {}),
      },
    };
    return {
      credential,
      ...(accountId !== undefined ? { accountLabel: accountId } : {}),
    };
  } catch (error) {
    throw remapLoginError(error, signal);
  }
}

export const kimiCodeAuth: AuthModule = {
  providerId: PROVIDER_ID,
  methods: ["device", "apiKey"],
  login: (method, inputs, events, signal) => loginKimiCode(method, inputs, events, signal),
  /** OMP refreshKimiToken via global fetch; the connector rotates with its own fetcher. */
  refresh: (credential, signal) => {
    if (credential.kind !== "oauth") {
      throw new BridgeError("invalidRequest", 'kimi-code refresh requires an "oauth" credential');
    }
    return rotateKimiToken({ credential, fetcher: platformFetch, signal, nowMs: Date.now() });
  },
};

export const providerDefinition: ProviderDefinition = {
  id: "kimi-code",
  displayName: "Kimi Code",
  supportTier: "excluded",
  connectorTransport: "builtin-kimi-code",
  authMethods: ["device","apiKey"],
  credentialKinds: ["oauth","apiKey"],
  productKind: "quota",
  sourceKind: "firstPartyApi",
  authorizationBasis: "subscriptionOAuth",
  declaredUnit: "unknown",
  declaredWindows: ["5h","7d"],
  pollingPolicy: "notPolled",
  loginFields: [],
  ompDerived: true,
};
