/**
 * Cursor provider module (auth + usage):
 *
 * - Usage: the unchanged upstream copy at
 *   bridge/upstream/copies/packages/ai/src/usage/cursor.ts, connected through
 *   bridge/src/connectors/upstream.ts (fetchUpstreamUsage). The hand-ported
 *   quota reader and its local parsing helpers are gone: one reader per
 *   provider.
 * - Auth (still ours, hand-ported from the pinned oh-my-pi checkout):
 *   packages/ai/src/registry/oauth/cursor.ts (PKCE + UUID browser login,
 *   auth polling, token refresh, JWT subject/expiry helpers).
 *
 * Kept from the OMP auth source:
 * - Browser login: PKCE verifier/challenge + random UUID -> open
 *   https://cursor.com/loginDeepControl?challenge=&uuid=&mode=login&redirectTarget=cli,
 *   then GET https://api2.cursor.sh/auth/poll?uuid=<uuid>&verifier=<verifier>
 *   with no headers; 404 = not-yet-authorized (1.2x backoff capped at 10s,
 *   error budget reset), any other failure counts toward the 3-consecutive
 *   -error budget, 150 attempts max, JSON { accessToken, refreshToken }.
 * - Refresh: POST https://api2.cursor.sh/auth/exchange_user_api_key with
 *   Authorization: Bearer <refresh-token> and body "{}"; response
 *   { accessToken, refreshToken } (missing refreshToken keeps the old one).
 *   Cursor's refresh endpoint is NOT a grant_type=refresh_token form
 *   endpoint, so the connector rule's generic rotation body is replaced by
 *   this exact OMP request (rotation trigger/retry/refreshedCredential
 *   semantics still follow the bridge contract).
 * - Token expiry: JWT exp * 1000 - 5min, fallback now + 1h.
 * - The browser credential carries refreshEndpoint + identity { userId }
 *   (JWT sub after "|"); OMP's Cursor flow embeds no OAuth client id, so
 *   oauth.clientId stays unset rather than inventing one. accountLabel is
 *   the extracted userId (the only identity the OMP login flow yields).
 * - Browser login emits the openUrl + waiting auth events; the poll sleeps
 *   are injectable (Bun.sleep in production) so tests never depend on
 *   wall-clock delays, and the login AbortSignal is honored between poll
 *   attempts.
 * - apiKey login is a bridge addition (OMP's registry offers browser OAuth
 *   only); the pasted key becomes { kind: "bearer" } because OMP's cursor
 *   usage provider accepts api_key credentials as the plain Bearer token.
 *   The bridge validates the key before returning it with the exact request
 *   the usage path makes (GET /auth/usage, Bearer key, Accept JSON) so an
 *   invalid key fails the login instead of the first usage fetch.
 * - OMP's malformed poll response would store undefined tokens; the bridge
 *   credential requires a secret, so a missing accessToken is a
 *   malformedPayload failure that still counts against OMP's consecutive
 *   error budget.
 *
 * Bridge usage wrapper on top of the unchanged reader:
 * - The shared connection maps upstream limits to our wire rows, computes
 *   wire severity, reports failed limit-carrying calls as unread rows and
 *   keeps typed errors; no quota normalization lives in this file.
 * - OAuth rotation stays in the bridge: pre-rotate before the first upstream
 *   call when oauth.expiresAtMs is missing or within 60s of nowMs and a
 *   refresh token + refreshEndpoint exist; on a 401 from the reader rotate
 *   once and retry once; every rotation returns refreshedCredential, and a
 *   failed usage fetch after a rotation carries it on the error envelope
 *   (the exchange can retire the old refresh token).
 * - One timeout signal built from request.deadlineAtMs - nowMs bounds the
 *   whole flow (rotation, first read and retry) and is combined into every
 *   fetch handed to the connection.
 */

import type { UpstreamReader } from "#upstream/usage";
import { cursorUsageProvider } from "#upstream/usage/cursor";
import type { ProviderDefinition } from "./definition";
import { defaultBrowserOpener, openInBrowser } from "../auth/open-browser";
import type { BrowserOpener } from "../auth/open-browser";
import { durableRotation, rethrowWithRefreshedCredential } from "../auth/refresh";
import { generatePKCE } from "../auth/pkce";
import { callProviderHttp } from "../connectors/provider-http";
import type { Fetcher } from "../connectors/provider-http";
import { fetchUpstreamUsage } from "../connectors/upstream";
import type { LimitCall } from "../connectors/upstream";
import type { AuthEvents, AuthMethod, AuthModule, ConnectorModule, LoginInputs, LoginResult } from "../dispatch";
import { BridgeError, isRecord } from "../protocol";
import type { BridgeCredential, BridgeRequest, BridgeSuccessResponse, OAuthCredential } from "../protocol";

const PROVIDER_ID = "cursor";
const CONNECTOR_VERSION = "cursor-1";

/** CURSOR_LOGIN_URL from OMP registry/oauth/cursor.ts. */
const CURSOR_LOGIN_URL = "https://cursor.com/loginDeepControl";
/** CURSOR_POLL_URL from OMP registry/oauth/cursor.ts. */
const CURSOR_POLL_URL = "https://api2.cursor.sh/auth/poll";
/** CURSOR_REFRESH_URL from OMP registry/oauth/cursor.ts. */
const CURSOR_REFRESH_URL = "https://api2.cursor.sh/auth/exchange_user_api_key";
/** Legacy Cursor usage endpoint: apiKey validation probe and the copy's primary call. */
const AUTH_USAGE_URL = "https://api2.cursor.sh/auth/usage";

/** OMP poll tuning constants. */
const POLL_MAX_ATTEMPTS = 150;
const POLL_BASE_DELAY = 1000;
const POLL_MAX_DELAY = 10000;
const POLL_BACKOFF_MULTIPLIER = 1.2;

/** OMP getTokenExpiry: JWT exp minus a 5-minute skew. */
const EXPIRY_SKEW_MS = 5 * 60 * 1000;
/** OMP getTokenExpiry fallback when the token carries no exp claim. */
const FALLBACK_TOKEN_LIFETIME_MS = 3600 * 1000;
/** Bridge rotation contract: pre-rotate when expiry is this close. */
const ROTATION_WINDOW_MS = 60_000;

// ---------------------------------------------------------------------------
// Auth token helpers (OMP registry/oauth/cursor.ts)
// ---------------------------------------------------------------------------

/** decodeCursorAccessTokenPayload from OMP registry/oauth/cursor.ts. */
function decodeCursorAccessTokenPayload(token: string): unknown {
  const parts = token.split(".");
  if (parts.length !== 3) {
    return undefined;
  }
  const payload = parts[1];
  if (!payload) {
    return undefined;
  }
  return JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/")));
}

/** extractCursorAccessTokenUserId from OMP registry/oauth/cursor.ts. */
export function extractCursorAccessTokenUserId(token: string): string | undefined {
  try {
    const payload = decodeCursorAccessTokenPayload(token);
    if (!isRecord(payload) || typeof payload["sub"] !== "string") {
      return undefined;
    }
    const sub = payload["sub"];
    const parts = sub.split("|");
    const userId = (parts.length > 1 ? (parts[1] ?? sub) : sub).trim();
    return userId === "" ? undefined : userId;
  } catch {
    return undefined;
  }
}

/** getTokenExpiry from OMP registry/oauth/cursor.ts (exp - 5min, else +1h). */
function cursorTokenExpiry(token: string, nowMs: number): number {
  try {
    const decoded = decodeCursorAccessTokenPayload(token);
    if (isRecord(decoded) && typeof decoded["exp"] === "number") {
      return decoded["exp"] * 1000 - EXPIRY_SKEW_MS;
    }
  } catch {
    // OMP ignores parse errors and falls back to a 1h assumption.
  }
  return nowMs + FALLBACK_TOKEN_LIFETIME_MS;
}

// ---------------------------------------------------------------------------
// Usage connector (unchanged upstream copy via fetchUpstreamUsage)
// ---------------------------------------------------------------------------

export type CursorUsageInput = {
  readonly request: BridgeRequest;
  readonly fetcher: Fetcher;
  readonly nowMs: number;
};

/**
 * The usage question decides. The dashboard adds its limits, a weekly plan has
 * its own meter there, and the plan information says which of them count. GetMe
 * only names the account and is not asked. A rate limit of one holds for all.
 */
const LEGACY_ANSWER_FIELDS = [
  "startOfMonth", "billingCycleEnd", "endOfMonth", "resetsAt", "nextReset", "billingCycleStart", "startOfBillingCycle",
  "requests", "planUsage", "coreRequests", "cacheRequests",
] as const;
const SUMMARY_ANSWER_FIELDS = [
  "individualUsage", "membershipType", "startOfMonth", "billingCycleEnd", "endOfMonth", "resetsAt", "nextReset",
  "billingCycleStart", "startOfBillingCycle",
] as const;
const LIMIT_CALLS: Readonly<Record<string, LimitCall>> = {
  [AUTH_USAGE_URL]: { limit: "legacy", ends: "always", answerFields: LEGACY_ANSWER_FIELDS },
  "https://cursor.com/api/usage-summary": { limit: "summary", ends: [429], answerFields: SUMMARY_ANSWER_FIELDS },
  "https://api2.cursor.sh/aiserver.v1.DashboardService/GetPlanInfo": { ends: [429], answerFields: ["planInfo"] },
  "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage": {
    limit: "current-period", ends: [429], answerFields: ["planUsage", "enabled", "billingCycleEnd"],
  },
};

/**
 * A good answer without a usable limit is an account with nothing to show;
 * failed calls are named before that. The copy waits for the DashboardService
 * before it gives out finished limits, so each call there gets a sixth of the
 * time: 5 of the app's 30 seconds.
 */
function cursorReader(timeMs: number): UpstreamReader {
  return {
    id: cursorUsageProvider.id,
    fetchUsage: async (params, context) => ({ limits: ((await cursorUsageProvider.fetchUsage(params, {
      ...context,
      fetch: (target, init) => context.fetch(target, String(target).includes("DashboardService")
        ? { ...init, signal: AbortSignal.any([...(init?.signal ? [init.signal] : []), AbortSignal.timeout(Math.max(1, timeMs / 6))]) }
        : init),
    }))?.limits ?? [])
      // On-demand use that is off comes as 0 of 0: no limit, and not one that could not be read.
      .filter(({ amount: { used = 0, limit = 1 } }) => used >= 0 && limit > 0) }),
  };
}

type UsableCredential = Exclude<BridgeCredential, { kind: "none" }>;

export async function fetchCursorUsage(input: CursorUsageInput): Promise<BridgeSuccessResponse> {
  const { request, fetcher, nowMs } = input;
  if (request.providerId !== PROVIDER_ID) {
    throw new BridgeError("invalidProvider", `cursor connector received providerId "${request.providerId}"`);
  }
  const originalCredential = request.credential;
  if (originalCredential === undefined || originalCredential.kind === "none") {
    throw new BridgeError("missingCredential", "cursor usage requires a credential");
  }
  const signal = AbortSignal.timeout(Math.max(1, request.deadlineAtMs - nowMs));

  let refreshed: OAuthCredential | undefined;
  try {
    let credential: UsableCredential = originalCredential;
    if (needsCursorRotation(credential, nowMs)) {
      credential = await rotateCursorToken(credential, fetcher, signal, nowMs);
      refreshed = credential;
    }

    const readUsage = (active: UsableCredential) => fetchUpstreamUsage({
      reader: cursorReader(request.deadlineAtMs - nowMs),
      request: { ...request, credential: active },
      fetcher,
      signal,
      nowMs,
      connectorVersion: CONNECTOR_VERSION,
      sourceKind: "privateApi",
      endpointLabel: "Cursor quota",
      limitCall: (url) => LIMIT_CALLS[url],
    });

    const response = await readUsage(credential).catch(async (error: unknown) => {
      // Bridge rotation contract: one rotate + retry on a 401 from /auth/usage.
      if (!(error instanceof BridgeError) || error.kind !== "authRequired"
        || credential.kind !== "oauth" || refreshed !== undefined || !canRotate(credential)) throw error;
      refreshed = await rotateCursorToken(credential, fetcher, signal, nowMs);
      return await readUsage(refreshed);
    });
    return refreshed === undefined ? response : { ...response, refreshedCredential: refreshed };
  } catch (error) {
    // Rotation durability: Cursor's exchange can retire the old refresh
    // token, so a rotated bundle must reach the caller even when the retried
    // usage work fails.
    throw rethrowWithRefreshedCredential(error, refreshed);
  }
}

export const cursorConnector: ConnectorModule = {
  providerId: PROVIDER_ID,
  connectorVersion: CONNECTOR_VERSION,
  fetchUsage: fetchCursorUsage,
};

function canRotate(credential: OAuthCredential): boolean {
  return credential.oauth.refresh !== undefined && credential.oauth.refreshEndpoint !== undefined;
}

function needsCursorRotation(credential: BridgeCredential, nowMs: number): credential is OAuthCredential {
  if (credential.kind !== "oauth" || !canRotate(credential)) {
    return false;
  }
  const expiresAtMs = credential.oauth.expiresAtMs;
  return expiresAtMs === undefined || expiresAtMs - nowMs <= ROTATION_WINDOW_MS;
}

// ---------------------------------------------------------------------------
// Auth module (OMP packages/ai/src/registry/oauth/cursor.ts + registry/cursor.ts)
// ---------------------------------------------------------------------------

const platformFetch: Fetcher = (url, init) => fetch(url, init);

export type CursorLoginDeps = {
  readonly fetcher: Fetcher;
  /** Injectable browser opener; defaults to the macOS `open` spawn. */
  readonly openBrowser?: BrowserOpener;
  /** Injectable poll sleep; defaults to Bun.sleep so tests stay instant. */
  readonly sleep?: (ms: number) => Promise<void>;
};

function cursorLoginCancelled(): BridgeError {
  return new BridgeError("timeout", "Cursor login was cancelled");
}

function throwIfCursorLoginCancelled(signal: AbortSignal): void {
  if (signal.aborted) {
    throw cursorLoginCancelled();
  }
}

/** Dispatch a cursor login by method (tests inject deps; production uses fetch). */
export async function loginCursor(
  method: AuthMethod,
  inputs: LoginInputs,
  events: AuthEvents,
  signal: AbortSignal,
  deps: CursorLoginDeps,
): Promise<LoginResult> {
  try {
    if (signal.aborted) {
      throw cursorLoginCancelled();
    }
    if (method === "browser") {
      return await loginCursorBrowser(events, signal, deps);
    }
    if (method === "apiKey") {
      return await loginCursorApiKey(inputs, events, signal, deps);
    }
    throw new BridgeError("invalidRequest", `provider "cursor" does not offer login method "${method}"`);
  } catch (error) {
    if (error instanceof BridgeError) {
      if (error.kind === "timeout" && signal.aborted) {
        throw cursorLoginCancelled();
      }
      throw error;
    }
    if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
      throw cursorLoginCancelled();
    }
    throw error;
  }
}

export const cursorAuth: AuthModule = {
  providerId: PROVIDER_ID,
  methods: ["browser", "apiKey"],
  login: (method, inputs, events, signal) => loginCursor(method, inputs, events, signal, { fetcher: platformFetch }),
  refresh: (credential, signal) => refreshCursorCredential(credential, signal),
};

/** OMP-like per-request bound for the apiKey validation probe. */
const API_KEY_VALIDATION_TIMEOUT_MS = 30_000;

/**
 * Bridge addition (OMP accepts api_key credentials for usage): the pasted
 * access token / API key is validated with the exact request the usage path
 * makes (GET /auth/usage, the raw key as the plain Bearer token) before it
 * becomes a bearer credential, trimmed like OMP.
 */
async function loginCursorApiKey(
  inputs: LoginInputs,
  events: AuthEvents,
  signal: AbortSignal,
  deps: CursorLoginDeps,
): Promise<LoginResult> {
  events.onEvent({ type: "pasteHint", detail: "Cursor 액세스 토큰이나 API 키를 붙여넣어 주세요." });
  throwIfCursorLoginCancelled(signal);
  const secret = inputs.apiKey?.trim() ?? "";
  if (secret === "") {
    throw new BridgeError("invalidRequest", "cursor apiKey login requires inputs.apiKey");
  }
  events.onEvent({ type: "waiting", detail: "API 키를 확인하는 중…", step: "apiKeyValidation" });
  await callProviderHttp({
    call: {
      url: AUTH_USAGE_URL,
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${secret}`,
      },
    },
    fetcher: deps.fetcher,
    signal: AbortSignal.any([signal, AbortSignal.timeout(API_KEY_VALIDATION_TIMEOUT_MS)]),
    endpointLabel: "cursor API key validation endpoint",
  });
  return { credential: { kind: "bearer", secret } };
}

/**
 * OMP generateCursorAuthParams + loginCursor + pollCursorAuth: PKCE + UUID
 * login URL opened in the browser, then poll the auth endpoint until Cursor
 * hands back the token pair.
 */
async function loginCursorBrowser(events: AuthEvents, signal: AbortSignal, deps: CursorLoginDeps): Promise<LoginResult> {
  const { verifier, challenge } = await generatePKCE();
  const uuid = crypto.randomUUID();
  // OMP parameter order: challenge, uuid, mode, redirectTarget.
  const loginUrl = `${CURSOR_LOGIN_URL}?${new URLSearchParams({
    challenge,
    uuid,
    mode: "login",
    redirectTarget: "cli",
  }).toString()}`;

  events.onEvent({ type: "openUrl", url: loginUrl });
  
  events.onEvent({ type: "waiting", detail: "브라우저 로그인을 기다리는 중…", step: "browserLogin" });

  const { accessToken, refreshToken } = await pollCursorAuth(uuid, verifier, signal, deps);
  const userId = extractCursorAccessTokenUserId(accessToken);
  return {
    credential: {
      kind: "oauth",
      secret: accessToken,
      oauth: {
        access: accessToken,
        ...(refreshToken !== "" ? { refresh: refreshToken } : {}),
        expiresAtMs: cursorTokenExpiry(accessToken, Date.now()),
        refreshEndpoint: CURSOR_REFRESH_URL,
        ...(userId !== undefined ? { identity: { userId } } : {}),
      },
    },
    ...(userId !== undefined ? { accountLabel: userId } : {}),
  };
}

/** pollCursorAuth from OMP registry/oauth/cursor.ts (sleep-first, 1.2x backoff). */
async function pollCursorAuth(
  uuid: string,
  verifier: string,
  signal: AbortSignal,
  deps: CursorLoginDeps,
): Promise<{ accessToken: string; refreshToken: string }> {
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  let delay = POLL_BASE_DELAY;
  let consecutiveErrors = 0;

  for (let attempt = 0; attempt < POLL_MAX_ATTEMPTS; attempt++) {
    throwIfCursorLoginCancelled(signal);
    await sleep(delay);
    throwIfCursorLoginCancelled(signal);
    try {
      const response = await callProviderHttp({
        // OMP concatenates the query raw: ?uuid=<uuid>&verifier=<verifier>.
        call: { url: `${CURSOR_POLL_URL}?uuid=${uuid}&verifier=${verifier}` },
        fetcher: deps.fetcher,
        signal,
        endpointLabel: "cursor auth poll",
        statusMap: { 404: "noData" },
      });
      const data = await response.json();
      if (!isRecord(data) || typeof data["accessToken"] !== "string" || data["accessToken"] === "") {
        // OMP would store undefined tokens; bridge credentials need a secret.
        throw new BridgeError("malformedPayload", "cursor auth poll returned no access token");
      }
      return {
        accessToken: data["accessToken"],
        refreshToken: typeof data["refreshToken"] === "string" ? data["refreshToken"] : "",
      };
    } catch (error) {
      if (error instanceof BridgeError && error.kind === "timeout" && signal.aborted) {
        throw cursorLoginCancelled();
      }
      if (error instanceof BridgeError && error.kind === "noData") {
        // OMP: 404 means "not authorized yet" — reset the error budget and back off.
        consecutiveErrors = 0;
        delay = Math.min(delay * POLL_BACKOFF_MULTIPLIER, POLL_MAX_DELAY);
        continue;
      }
      consecutiveErrors += 1;
      if (consecutiveErrors >= 3) {
        throw new BridgeError("upstreamError", "Too many consecutive errors during Cursor auth polling");
      }
    }
  }
  throw new BridgeError("timeout", "Cursor authentication polling timeout");
}

/**
 * refreshCursorToken from OMP registry/oauth/cursor.ts, ported verbatim:
 * POST the exchange endpoint with the refresh token as Bearer and an empty
 * JSON body; a missing refreshToken keeps the current one.
 */
async function exchangeCursorToken(
  credential: OAuthCredential,
  fetcher: Fetcher,
  signal: AbortSignal,
  nowMs: number,
): Promise<OAuthCredential> {
  const refresh = credential.oauth.refresh;
  const refreshEndpoint = credential.oauth.refreshEndpoint;
  if (refresh === undefined || refreshEndpoint === undefined) {
    throw new BridgeError("authRequired", "cursor token refresh requires a refresh token and refresh endpoint");
  }
  const response = await callProviderHttp({
    call: {
      url: refreshEndpoint,
      method: "POST",
      headers: {
        Authorization: `Bearer ${refresh}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    },
    fetcher,
    signal,
    endpointLabel: "cursor token refresh",
  });
  const data = await response.json();
  if (!isRecord(data) || typeof data["accessToken"] !== "string" || data["accessToken"] === "") {
    throw new BridgeError("authRequired", "cursor token refresh returned no access token");
  }
  const access = data["accessToken"];
  const rotatedRefresh = typeof data["refreshToken"] === "string" && data["refreshToken"] !== "" ? data["refreshToken"] : refresh;
  return {
    kind: "oauth",
    secret: access,
    oauth: {
      access,
      refresh: rotatedRefresh,
      expiresAtMs: cursorTokenExpiry(access, nowMs),
      refreshEndpoint,
      ...(credential.oauth.clientId !== undefined ? { clientId: credential.oauth.clientId } : {}),
      ...(credential.oauth.identity !== undefined ? { identity: credential.oauth.identity } : {}),
    },
  };
}

const rotateCursorToken = durableRotation(exchangeCursorToken);

/** AuthModule.refresh surface over the OMP refreshCursorToken port. */
export async function refreshCursorCredential(
  credential: BridgeCredential,
  signal: AbortSignal,
  fetcher: Fetcher = platformFetch,
): Promise<BridgeCredential> {
  if (credential.kind !== "oauth" || !canRotate(credential)) {
    throw new BridgeError("invalidRequest", "cursor token refresh requires an oauth credential with a refresh token and endpoint");
  }
  return await rotateCursorToken(credential, fetcher, signal, Date.now());
}

export const providerDefinition: ProviderDefinition = {
  id: "cursor",
  displayName: "Cursor",
  supportTier: "excluded",
  connectorTransport: "builtin-cursor",
  authMethods: ["browser","apiKey"],
  credentialKinds: ["oauth","bearer"],
  productKind: "quota",
  sourceKind: "privateApi",
  authorizationBasis: "subscriptionOAuth",
  declaredUnit: "unknown",
  declaredWindows: ["monthly"],
  pollingPolicy: "notPolled",
  loginFields: [],
  ompDerived: true,
};
