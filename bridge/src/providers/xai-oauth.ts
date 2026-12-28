/**
 * xAI SuperGrok (xai-oauth) provider module: device-flow login, token refresh
 * and usage connector.
 *
 * Quota reading is the unchanged upstream copy
 * packages/ai/src/usage/xai-oauth.ts (with
 * packages/ai/src/registry/oauth/xai-oauth.ts for billing URL/headers, JWT
 * subject and userinfo identity) through the shared connection in
 * ../connectors/upstream. Auth stays ours, hand-ported from OMP
 * registry/oauth/xai-oauth.ts @ 8500092 (reviewed at d720e81):
 * - GET https://auth.x.ai/.well-known/openid-configuration discovery with
 *   token_endpoint pinned to https on x.ai / *.x.ai.
 * - RFC 8628 device flow against https://auth.x.ai/oauth2/device/code with
 *   client id b1a00492-073a-47ea-816f-4c329264a828 and scope
 *   "openid profile email offline_access grok-cli:access api:access",
 *   strict device-code parsing (all fields required, both verification URIs
 *   pinned to x.ai), authorization_pending / slow_down polling.
 * - Refresh re-runs discovery, then POSTs grant_type=refresh_token +
 *   client_id + refresh_token; the response refresh token wins, the previous
 *   one is the fallback; expiry minted five minutes early (SKEW_MS).
 * - Best-effort https://auth.x.ai/oauth2/userinfo identity (sub/email, email
 *   lowercased), stored with the credential and merged into a rotated bundle.
 *
 * Bridge contracts kept around the copy:
 * - Only OAuth credentials reach the billing proxy; paid API keys are a
 *   separate product (invalidPolicy).
 * - Rotation is ours: pre-rotate when expiresAtMs is missing or within 60s
 *   and refresh material exists; rotate once and retry once on a mid-flow
 *   401. A rotated bundle rides every success and error envelope
 *   (rethrowWithRefreshedCredential) because the refresh grant retires the old
 *   token.
 * - Typed errors come from the shared connection: 401 authRequired, 403
 *   permissionDenied, 429 rateLimited with Retry-After, deadline timeout,
 *   malformed/invalid answer malformedPayload, upstreamError and transport.
 *   A credential the copy skips (expired token, no request) is authRequired.
 * - When one of the two billing calls fails and the other yields limits, the
 *   connection appends an unread row instead of dropping or zeroing it; both
 *   /v1/billing addresses carry limits, userinfo does not.
 * - Identity enrichment runs here once (15s bound inside the bridge deadline;
 *   parent cancellation is timeout, never optional success) and is merged
 *   into a rotated credential; the copy's duplicate lookup gets an empty
 *   answer. Billing calls keep the request deadline and reject redirects.
 * - The copy compares expiresAt and the inferred-weekly period with
 *   Date.now(); the credential expiry is handed over on that clock (same
 *   remaining lifetime as nowMs) so expired tokens are still skipped.
 * - Wire severity uses shared bridge bands (severityForFraction via the
 *   connection), window ids/labels stay the copy's limit id/label, and 1.3.0
 *   has no metadata or notes field (upstream billingKind, endpoint, advisory
 *   note and raw payload are not on the wire).
 */

import { xaiOauthUsageProvider } from "#upstream/usage/xai-oauth";
import type { ProviderDefinition } from "./definition";
import { DeviceFlowCancelledError, DeviceFlowFailedError, pollOAuthDeviceCodeFlow } from "../auth/device";
import type { OAuthDeviceCodePollResult } from "../auth/device";
import { durableRotation, rethrowWithRefreshedCredential } from "../auth/refresh";
import { callProviderHttp } from "../connectors/provider-http";
import type { Fetcher } from "../connectors/provider-http";
import { fetchUpstreamUsage } from "../connectors/upstream";
import type { LimitCall } from "../connectors/upstream";
import type { AuthEvents, AuthMethod, AuthModule, ConnectorModule, LoginInputs, LoginResult } from "../dispatch";
import { BridgeError, isRecord } from "../protocol";
import type { BridgeErrorKind, BridgeRequest, BridgeSuccessResponse, OAuthCredential } from "../protocol";

const PROVIDER_ID = "xai-oauth";
const CONNECTOR_VERSION = "xai-oauth-1";

// Fixed xAI OAuth constants, verbatim from OMP registry/oauth/xai-oauth.ts @ 8500092.
const XAI_OAUTH_ISSUER = "https://auth.x.ai";
const XAI_OAUTH_DISCOVERY_URL = `${XAI_OAUTH_ISSUER}/.well-known/openid-configuration`;
const XAI_OAUTH_DEVICE_CODE_URL = `${XAI_OAUTH_ISSUER}/oauth2/device/code`;
const XAI_OAUTH_USERINFO_URL = `${XAI_OAUTH_ISSUER}/oauth2/userinfo`;
const XAI_OAUTH_CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828";
const XAI_OAUTH_SCOPE = "openid profile email offline_access grok-cli:access api:access";

/** OMP ACCESS_TOKEN_CLIENT_SKEW_MS: mint absolute expiries five minutes early. */
const ACCESS_TOKEN_CLIENT_SKEW_MS = 5 * 60 * 1000;
/** OMP DISCOVERY_TIMEOUT_MS. */
const DISCOVERY_TIMEOUT_MS = 15_000;
/** OMP TOKEN_REQUEST_TIMEOUT_MS (device-auth and token requests). */
const TOKEN_REQUEST_TIMEOUT_MS = 20_000;
/** Bridge wire contract: pre-rotate when expiry is missing or within 60s. */
const ROTATION_THRESHOLD_MS = 60 * 1000;

const DEVICE_CODE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";
const DEVICE_CANCEL_MESSAGE = "Login cancelled";

const platformFetch: Fetcher = (url, init) => fetch(url, init);

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readErrorDetail(response: Response): Promise<string> {
  try {
    return (await response.text()).trim();
  } catch {
    // Ignore body-read failures; the status code is the diagnostic.
    return "";
  }
}

// ---------------------------------------------------------------------------
// Endpoint pinning (OMP validateXAIEndpoint)
// ---------------------------------------------------------------------------

/** Auth endpoints live on the OIDC issuer, not the billing proxy host. */
function isXaiAuthHostname(host: string): boolean {
  return host === "x.ai" || host.endsWith(".x.ai");
}

function isXaiEndpoint(url: string, field: string, isHostAllowed: (host: string) => boolean): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new BridgeError("malformedPayload", `Invalid xAI ${field}: ${url}`);
  }
  if (parsed.protocol !== "https:") {
    throw new BridgeError("malformedPayload", `Invalid xAI ${field}: ${url}`);
  }
  const host = parsed.hostname.toLowerCase();
  if (host === "" || !isHostAllowed(host)) {
    throw new BridgeError("malformedPayload", `Invalid xAI ${field}: ${url}`);
  }
  return url;
}

/** OMP validateXAIEndpoint: HTTPS on x.ai / *.x.ai. */
function validateXaiAuthEndpoint(url: string, field: string): string {
  return isXaiEndpoint(url, field, isXaiAuthHostname);
}

// ---------------------------------------------------------------------------
// Access-token JWT helpers (OMP parseXAIAccessTokenPayload / extractSubject)
// ---------------------------------------------------------------------------

function parseXaiAccessTokenPayload(jwt: string): Record<string, unknown> | null {
  try {
    if (typeof jwt !== "string" || !jwt.includes(".")) return null;
    const parts = jwt.split(".");
    const payloadPart = parts.length >= 2 ? parts[1] : undefined;
    if (payloadPart === undefined || payloadPart === "") return null;
    const decoded: unknown = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8"));
    return isRecord(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

/** Stable xAI subject UUID from the access-token JWT (unverified signature). */
function extractXaiAccessTokenSubject(jwt: string): string | undefined {
  const sub = parseXaiAccessTokenPayload(jwt)?.["sub"];
  return typeof sub === "string" && sub.trim() !== "" ? sub.trim() : undefined;
}

// ---------------------------------------------------------------------------
// OIDC discovery + userinfo identity (OMP xaiOAuthDiscovery / fetchXAIOAuthIdentity)
// ---------------------------------------------------------------------------

/** Fetch xAI's OIDC discovery document and return the validated token endpoint. */
async function discoverXaiTokenEndpoint(fetcher: Fetcher, signal: AbortSignal): Promise<string> {
  const response = await callProviderHttp({
    call: {
      url: XAI_OAUTH_DISCOVERY_URL,
      method: "GET",
      headers: { Accept: "application/json" },
    },
    fetcher,
    signal,
    endpointLabel: "xAI OIDC discovery",
  });
  const payload = await response.json();
  if (!isRecord(payload)) {
    throw new BridgeError("malformedPayload", "xAI OIDC discovery response was not a JSON object.");
  }
  const tokenEndpoint = typeof payload["token_endpoint"] === "string" ? payload["token_endpoint"].trim() : "";
  if (tokenEndpoint === "") {
    throw new BridgeError("malformedPayload", "xAI OIDC discovery response was missing token_endpoint.");
  }
  return validateXaiAuthEndpoint(tokenEndpoint, "token_endpoint");
}

type XaiIdentity = {
  readonly accountId?: string;
  readonly email?: string;
};

/**
 * Best-effort OIDC userinfo for a valid access token (OMP fetchXAIOAuthIdentity):
 * Identity-only HTTP failures are optional; parent cancellation is not.
 */
async function fetchXaiIdentity(
  accessToken: string,
  fetcher: Fetcher,
  signal: AbortSignal,
  timeoutSignal: (ms: number) => AbortSignal = AbortSignal.timeout,
): Promise<XaiIdentity | null> {
  const token = accessToken.trim();
  if (token === "") return null;
  try {
    const response = await callProviderHttp({
      call: {
        url: XAI_OAUTH_USERINFO_URL,
        method: "GET",
        redirect: "error",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
        },
      },
      fetcher,
      signal: AbortSignal.any([signal, timeoutSignal(DISCOVERY_TIMEOUT_MS)]),
      endpointLabel: "xAI OIDC userinfo",
      extraSecrets: [token],
    });
    const payload = await response.json();
    if (signal.aborted) throw new BridgeError("timeout", "xAI identity lookup was cancelled");
    if (!isRecord(payload)) return null;
    const sub = typeof payload["sub"] === "string" && payload["sub"].trim() !== "" ? payload["sub"].trim() : undefined;
    const email = typeof payload["email"] === "string" && payload["email"].trim() !== "" ? payload["email"].trim() : undefined;
    const name = typeof payload["name"] === "string" && payload["name"].trim() !== "" ? payload["name"].trim() : undefined;
    if (sub === undefined && email === undefined && name === undefined) return null;
    // OMP keeps name for the presence check but stores only accountId/email.
    return {
      ...(sub !== undefined ? { accountId: sub } : {}),
      ...(email !== undefined ? { email: email.toLowerCase() } : {}),
    };
  } catch (error) {
    if (signal.aborted) throw new BridgeError("timeout", "xAI identity lookup was cancelled");
    if (error instanceof BridgeError) return null;
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Token refresh (OMP refreshXAIOAuthToken via the bridge rotation contract)
// ---------------------------------------------------------------------------

/** OMP parseXAITokenResponse fields; `error` carries the exact OMP message. */
type XaiTokenParse =
  | { readonly error: string }
  | { readonly access: string; readonly refresh: string; readonly expiresInSeconds: number };

function parseXaiTokenPayload(payload: unknown, label: string, refreshTokenFallback?: string): XaiTokenParse {
  if (!isRecord(payload)) {
    return { error: `${label} was not a JSON object` };
  }
  const accessToken = typeof payload["access_token"] === "string" ? payload["access_token"] : "";
  const responseRefreshToken = typeof payload["refresh_token"] === "string" ? payload["refresh_token"] : "";
  const refreshToken = responseRefreshToken !== "" ? responseRefreshToken : refreshTokenFallback ?? "";
  const expiresInSeconds = payload["expires_in"];
  if (accessToken === "") {
    return { error: `${label} missing access_token` };
  }
  if (refreshToken === "") {
    return { error: `${label} missing refresh_token` };
  }
  if (typeof expiresInSeconds !== "number" || !Number.isFinite(expiresInSeconds)) {
    return { error: `${label} missing expires_in` };
  }
  return { access: accessToken, refresh: refreshToken, expiresInSeconds };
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

/** Merge identity back into a credential (OMP withXAIOAuthIdentity outcome). */
function withXaiIdentity(
  credential: OAuthCredential,
  accountId: string | undefined,
  email: string | undefined,
): OAuthCredential {
  if (accountId === undefined && email === undefined) {
    return credential;
  }
  return {
    ...credential,
    oauth: {
      ...credential.oauth,
      identity: {
        ...credential.oauth.identity,
        ...(accountId !== undefined ? { accountId } : {}),
        ...(email !== undefined ? { email } : {}),
      },
    },
  };
}

/**
 * Rotate the OAuth token exactly as OMP refreshXAIOAuthToken: re-run OIDC
 * discovery (re-validating the token endpoint before sending the stored
 * refresh token), then POST grant_type=refresh_token + client_id +
 * refresh_token. The response refresh token wins, the previous one is the
 * fallback; the new expiry is minted five minutes early.
 */
async function exchangeXaiToken(input: {
  readonly credential: OAuthCredential;
  readonly fetcher: Fetcher;
  readonly signal: AbortSignal;
  readonly nowMs: number;
}): Promise<OAuthCredential> {
  const oauth = input.credential.oauth;
  if (oauth.refresh === undefined || oauth.refreshEndpoint === undefined) {
    throw new BridgeError("authRequired", "xAI token refresh requires a refresh token and refresh endpoint");
  }
  const tokenEndpoint = await discoverXaiTokenEndpoint(input.fetcher, input.signal);
  const response = await callProviderHttp({
    call: {
      url: tokenEndpoint,
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: XAI_OAUTH_CLIENT_ID,
        refresh_token: oauth.refresh,
      }).toString(),
    },
    fetcher: input.fetcher,
    signal: input.signal,
    endpointLabel: "xAI token refresh",
    extraSecrets: [oauth.access, oauth.refresh],
  });

  const parsed = parseXaiTokenPayload(await response.json(), "xAI token refresh response", oauth.refresh);
  if ("error" in parsed) {
    throw new BridgeError("authRequired", parsed.error);
  }
  return {
    kind: "oauth",
    secret: parsed.access,
    oauth: {
      access: parsed.access,
      refresh: parsed.refresh,
      expiresAtMs: input.nowMs + parsed.expiresInSeconds * 1000 - ACCESS_TOKEN_CLIENT_SKEW_MS,
      refreshEndpoint: tokenEndpoint,
      clientId: oauth.clientId ?? XAI_OAUTH_CLIENT_ID,
      ...(oauth.identity !== undefined ? { identity: oauth.identity } : {}),
    },
  };
}

const rotateXaiToken = durableRotation(exchangeXaiToken);

// ---------------------------------------------------------------------------
// Usage connector (unchanged upstream copy through fetchUpstreamUsage)
// ---------------------------------------------------------------------------

function amountValue(value: unknown): number | undefined {
  if (!isRecord(value)) return undefined;
  const raw = value["val"];
  if (typeof raw === "number" && Number.isFinite(raw)) return raw >= 0 ? raw : undefined;
  if (typeof raw === "string" && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return undefined;
}

function isoMs(value: unknown): number | undefined {
  if (typeof value !== "string" || value === "") return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Upstream confirmsNoMonthlyQuota: an active inferred weekly answer says no monthly quota. */
function inferredWeeklyNoQuota(config: Readonly<Record<string, unknown>>): boolean {
  if (config["creditUsagePercent"] !== undefined && config["creditUsagePercent"] !== null) return false;
  const period = config["currentPeriod"];
  if (!isRecord(period)) return false;
  const start = isoMs(period["start"]);
  const end = isoMs(period["end"]);
  const type = typeof period["type"] === "string" ? period["type"] : "";
  return start !== undefined && end !== undefined && end > start && end > Date.now() && type.toUpperCase().includes("WEEK");
}

/** What a monthly HTTP 200 answer means to the reader (upstream answers). */
function monthlyProblem(answer: unknown): BridgeErrorKind | undefined {
  if (!isRecord(answer) || !isRecord(answer["config"])) return "malformedPayload";
  const config = answer["config"];
  const limit = amountValue(config["monthlyLimit"]);
  if (limit === 0) return "noData";
  if (limit !== undefined && limit > 0) {
    const used = amountValue(config["used"]);
    const start = isoMs(config["billingPeriodStart"]);
    const end = isoMs(config["billingPeriodEnd"]);
    return used !== undefined && start !== undefined && end !== undefined && end > start
      ? undefined
      : "malformedPayload";
  }
  if (config["monthlyLimit"] !== undefined || config["used"] !== undefined) return "malformedPayload";
  return inferredWeeklyNoQuota(config) ? "noData" : "malformedPayload";
}

/** The two billing addresses have different limit names; userinfo is extra. */
function xaiLimitCall(url: string): LimitCall | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname !== "cli-chat-proxy.grok.com" ||
    parsed.pathname !== "/v1/billing"
  ) {
    return undefined;
  }
  if (parsed.searchParams.get("format") === "credits") return { limit: "credits" };
  return { limit: "monthly", problem: monthlyProblem };
}

/**
 * The copied reader compares expiresAt with the wall clock (Date.now()), while
 * the bridge decides freshness against the request's nowMs. Pass the same
 * remaining lifetime on the reader's clock so an expired token stays skipped
 * and a fresh one is still sent.
 */
function readerRequest(request: BridgeRequest, credential: OAuthCredential, nowMs: number): BridgeRequest {
  const expiresAtMs = credential.oauth.expiresAtMs;
  if (expiresAtMs === undefined) {
    return { ...request, credential };
  }
  return {
    ...request,
    credential: {
      ...credential,
      oauth: { ...credential.oauth, expiresAtMs: Date.now() + (expiresAtMs - nowMs) },
    },
  };
}

/** Provider-local clock seam; the registered connector uses native deadlines. */
export const createXaiOauthConnector = (
  timeoutSignal: (ms: number) => AbortSignal = AbortSignal.timeout,
): ConnectorModule => ({
  providerId: PROVIDER_ID,
  connectorVersion: CONNECTOR_VERSION,
  async fetchUsage({ request, fetcher, nowMs }): Promise<BridgeSuccessResponse> {
    if (request.providerId !== PROVIDER_ID) {
      throw new BridgeError("invalidProvider", `unsupported provider: ${request.providerId}`);
    }
    const credential = request.credential;
    if (credential === undefined) {
      throw new BridgeError("missingCredential", "xai-oauth usage requires a credential");
    }
    // OMP supports() gate: only OAuth access credentials; paid xAI API keys
    // are a separate product and must never be sent to the billing proxy.
    if (credential.kind !== "oauth") {
      throw new BridgeError(
        "invalidPolicy",
        'xai-oauth usage requires an "oauth" credential; xAI API keys are a separate product',
      );
    }
    if (credential.oauth.access.trim() === "") {
      throw new BridgeError("authRequired", "xai-oauth credential carries no access token");
    }

    const signal = timeoutSignal(Math.max(1, request.deadlineAtMs - nowMs));
    let oauth = credential;
    let refreshedCredential: OAuthCredential | undefined;

    try {
      if (needsPreRotation(oauth.oauth, nowMs)) {
        oauth = await rotateXaiToken({ credential: oauth, fetcher, signal, nowMs });
        refreshedCredential = oauth;
      }

      // Best-effort identity (OMP fetchUsage): query userinfo only when the
      // stored credential lacks an email, then resolve the account id from the
      // response, the stored identity or the access-token JWT subject.
      let email = oauth.oauth.identity?.["email"]?.trim().toLowerCase();
      let accountId = oauth.oauth.identity?.["accountId"];
      // An expired token with no refresh material is skipped by the copy before
      // any request; do not spend an identity lookup on it either.
      const expiredWithoutRefresh =
        oauth.oauth.expiresAtMs !== undefined &&
        oauth.oauth.expiresAtMs <= nowMs &&
        !hasRefreshMaterial(oauth.oauth);
      if (!expiredWithoutRefresh && email === undefined) {
        const identity = await fetchXaiIdentity(oauth.oauth.access, fetcher, signal, timeoutSignal);
        if (identity !== null) {
          accountId = identity.accountId ?? accountId;
          email = identity.email;
        }
      }
      if (accountId === undefined) {
        accountId = extractXaiAccessTokenSubject(oauth.oauth.access);
      }

      const read = (): Promise<BridgeSuccessResponse> => {
        const scopedFetcher: Fetcher = async (url, init) => {
          // This connector already ran the optional userinfo lookup; give the
          // copy an empty answer instead of a duplicate identity request.
          if (url === XAI_OAUTH_USERINFO_URL) {
            return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
          }
          const readerSignal = init.signal;
          const combined = readerSignal === undefined || readerSignal === null ? signal : AbortSignal.any([readerSignal, signal]);
          return fetcher(url, { ...init, signal: combined });
        };
        return fetchUpstreamUsage({
          reader: xaiOauthUsageProvider,
          request: readerRequest(request, oauth, nowMs),
          fetcher: scopedFetcher,
          nowMs,
          connectorVersion: CONNECTOR_VERSION,
          sourceKind: "privateApi",
          endpointLabel: "xAI CLI billing",
          limitCall: xaiLimitCall,
          credentialFields: {
            ...(accountId !== undefined ? { accountId } : {}),
            ...(email !== undefined ? { email } : {}),
          },
        });
      };

      let response: BridgeSuccessResponse;
      try {
        response = await read();
      } catch (error) {
        const retryWithRotation =
          error instanceof BridgeError &&
          error.kind === "authRequired" &&
          refreshedCredential === undefined &&
          hasRefreshMaterial(oauth.oauth);
        if (!retryWithRotation) {
          throw error;
        }
        // 401 mid-flow: rotate once, retry the billing probe once.
        oauth = await rotateXaiToken({ credential: oauth, fetcher, signal, nowMs });
        refreshedCredential = oauth;
        response = await read();
      }

      if (refreshedCredential === undefined) {
        return response;
      }
      return { ...response, refreshedCredential: withXaiIdentity(refreshedCredential, accountId, email) };
    } catch (error) {
      // Rotation durability: xAI's refresh grant retires the old refresh
      // token, so a rotated bundle must reach the caller even when the
      // retried billing probe fails.
      throw rethrowWithRefreshedCredential(error, refreshedCredential);
    }
  },
});

export const xaiOauthConnector = createXaiOauthConnector();

// ---------------------------------------------------------------------------
// Auth module (OMP registry/oauth/xai-oauth.ts loginXAIOAuth)
// ---------------------------------------------------------------------------

interface XaiDeviceAuthorization {
  readonly deviceCode: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly verificationUriComplete: string;
  readonly expiresInSeconds: number;
  readonly intervalSeconds: number;
}

/** OMP parseXAIDeviceAuthorization: every field required, endpoints pinned. */
function parseXaiDeviceAuthorization(payload: unknown): XaiDeviceAuthorization {
  if (!isRecord(payload)) {
    throw new DeviceFlowFailedError("xAI device-code response was not a JSON object.");
  }
  const deviceCode = typeof payload["device_code"] === "string" ? payload["device_code"].trim() : "";
  const userCode = typeof payload["user_code"] === "string" ? payload["user_code"].trim() : "";
  const verificationUri = typeof payload["verification_uri"] === "string" ? payload["verification_uri"].trim() : "";
  const verificationUriComplete =
    typeof payload["verification_uri_complete"] === "string" ? payload["verification_uri_complete"].trim() : "";
  const expiresInSeconds = payload["expires_in"];
  const intervalSeconds = payload["interval"];
  if (
    deviceCode === "" ||
    userCode === "" ||
    verificationUri === "" ||
    verificationUriComplete === "" ||
    typeof expiresInSeconds !== "number" ||
    !Number.isFinite(expiresInSeconds) ||
    expiresInSeconds <= 0 ||
    typeof intervalSeconds !== "number" ||
    !Number.isFinite(intervalSeconds) ||
    intervalSeconds <= 0
  ) {
    throw new DeviceFlowFailedError("xAI device-code response missing or invalid required fields.");
  }
  validateXaiAuthEndpoint(verificationUri, "verification_uri");
  validateXaiAuthEndpoint(verificationUriComplete, "verification_uri_complete");
  return {
    deviceCode,
    userCode,
    verificationUri,
    verificationUriComplete,
    expiresInSeconds,
    intervalSeconds,
  };
}

/** OMP requestXAIDeviceAuthorization: form POST client_id + scope. */
async function requestXaiDeviceAuthorization(fetcher: Fetcher, signal: AbortSignal): Promise<XaiDeviceAuthorization> {
  let response: Response;
  try {
    response = await fetcher(XAI_OAUTH_DEVICE_CODE_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({
        client_id: XAI_OAUTH_CLIENT_ID,
        scope: XAI_OAUTH_SCOPE,
      }).toString(),
      signal: AbortSignal.any([signal, AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS)]),
    });
  } catch (error) {
    if (signal.aborted) throw new DeviceFlowCancelledError(DEVICE_CANCEL_MESSAGE);
    throw new DeviceFlowFailedError(`xAI device-code request failed: ${errorMessage(error)}`);
  }

  if (!response.ok) {
    const detail = await readErrorDetail(response);
    throw new DeviceFlowFailedError(`xAI device-code request failed: ${response.status}${detail !== "" ? ` ${detail}` : ""}`);
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    throw new DeviceFlowFailedError(`xAI device-code response returned invalid JSON: ${errorMessage(error)}`);
  }
  return parseXaiDeviceAuthorization(payload);
}

/** Tokens minted by the device flow (OMP requires refresh_token + expires_in). */
type XaiFlowTokens = {
  readonly access: string;
  readonly refresh: string;
  readonly expiresAtMs: number;
};

/** OMP pollXAIDeviceToken: device_code grant, pending/slow_down, strict parse. */
async function pollXaiDeviceToken(input: {
  readonly tokenEndpoint: string;
  readonly deviceCode: string;
  readonly fetcher: Fetcher;
  readonly signal: AbortSignal;
  readonly now: () => number;
}): Promise<OAuthDeviceCodePollResult<XaiFlowTokens>> {
  let response: Response;
  try {
    response = await input.fetcher(input.tokenEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: DEVICE_CODE_GRANT_TYPE,
        client_id: XAI_OAUTH_CLIENT_ID,
        device_code: input.deviceCode,
      }).toString(),
      redirect: "error",
      signal: AbortSignal.any([input.signal, AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS)]),
    });
  } catch (error) {
    if (input.signal.aborted) throw new DeviceFlowCancelledError(DEVICE_CANCEL_MESSAGE);
    return { status: "failed", message: `xAI device-code token polling failed: ${errorMessage(error)}` };
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    return {
      status: "failed",
      message: `xAI device-code token polling returned invalid JSON: ${errorMessage(error)}`,
    };
  }

  if (response.ok) {
    const parsed = parseXaiTokenPayload(payload, "xAI device-code token response");
    if ("error" in parsed) {
      return { status: "failed", message: parsed.error };
    }
    return {
      status: "complete",
      value: {
        access: parsed.access,
        refresh: parsed.refresh,
        expiresAtMs: input.now() + parsed.expiresInSeconds * 1000 - ACCESS_TOKEN_CLIENT_SKEW_MS,
      },
    };
  }
  if (!isRecord(payload)) {
    return { status: "failed", message: `xAI device-code token polling failed: ${response.status}` };
  }

  const errorCode = typeof payload["error"] === "string" ? payload["error"] : "";
  if (errorCode === "authorization_pending") return { status: "pending" };
  if (errorCode === "slow_down") return { status: "slow_down" };

  const errorDescription = typeof payload["error_description"] === "string" ? payload["error_description"] : "";
  const detail = errorDescription !== "" ? errorDescription : errorCode !== "" ? errorCode : String(response.status);
  return { status: "failed", message: `xAI device-code token polling failed: ${detail}` };
}

function cancelled(): BridgeError {
  return new BridgeError("timeout", "xAI login was cancelled");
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

function authRequestSignal(signal: AbortSignal, timeoutMs: number): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
}

export type XaiOauthLoginDeps = {
  readonly fetcher?: Fetcher;
  /** Injectable clock; used for absolute expiry minting and polling cadence. */
  readonly now?: () => number;
  /** Injectable sleep; forwarded to the poll engine for deterministic tests. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Injectable identity deadline; independent from the parent login signal. */
  readonly identityTimeoutSignal?: (ms: number) => AbortSignal;
};

/**
 * Device-authorization login against auth.x.ai: OIDC discovery, RFC 8628
 * device code (openUrl with verification_uri_complete, code with user_code,
 * waiting event), token polling at the advertised interval, then the
 * best-effort userinfo identity merged into the stored credential.
 */
export async function loginXaiOauth(
  method: AuthMethod,
  _inputs: LoginInputs,
  events: AuthEvents,
  signal: AbortSignal,
  deps: XaiOauthLoginDeps = {},
): Promise<LoginResult> {
  if (signal.aborted) {
    throw cancelled();
  }
  if (method !== "device") {
    throw new BridgeError("invalidRequest", 'provider "xai-oauth" supports only device login');
  }
  const fetcher = deps.fetcher ?? platformFetch;
  const now = deps.now ?? Date.now;
  try {
    const tokenEndpoint = await discoverXaiTokenEndpoint(fetcher, authRequestSignal(signal, DISCOVERY_TIMEOUT_MS));
    const device = await requestXaiDeviceAuthorization(fetcher, signal);
    events.onEvent({ type: "openUrl", url: device.verificationUriComplete });
    events.onEvent({ type: "code", code: device.userCode, verificationUrl: device.verificationUri });
    events.onEvent({ type: "waiting", detail: "Waiting for xAI device authorization..." });

    const tokens = await pollOAuthDeviceCodeFlow({
      poll: () =>
        pollXaiDeviceToken({
          tokenEndpoint,
          deviceCode: device.deviceCode,
          fetcher,
          signal,
          now,
        }),
      intervalSeconds: device.intervalSeconds,
      expiresInSeconds: device.expiresInSeconds,
      signal,
      now,
      ...(deps.sleep !== undefined ? { sleep: deps.sleep } : {}),
    });

    const identity = await fetchXaiIdentity(tokens.access, fetcher, signal, deps.identityTimeoutSignal);
    const accountId = identity?.accountId ?? extractXaiAccessTokenSubject(tokens.access);
    const email = identity?.email;
    const credential: OAuthCredential = withXaiIdentity(
      {
        kind: "oauth",
        secret: tokens.access,
        oauth: {
          access: tokens.access,
          refresh: tokens.refresh,
          expiresAtMs: tokens.expiresAtMs,
          refreshEndpoint: tokenEndpoint,
          clientId: XAI_OAUTH_CLIENT_ID,
        },
      },
      accountId,
      email,
    );
    return {
      credential,
      ...(email !== undefined ? { accountLabel: email } : accountId !== undefined ? { accountLabel: accountId } : {}),
    };
  } catch (error) {
    throw remapLoginError(error, signal);
  }
}

export const xaiOauthAuth: AuthModule = {
  providerId: PROVIDER_ID,
  methods: ["device"],
  login: (method, inputs, events, signal) => loginXaiOauth(method, inputs, events, signal),
  /** OMP refreshXAIOAuthToken via global fetch; the connector rotates with its own fetcher. */
  refresh: (credential, signal) => {
    if (credential.kind !== "oauth") {
      throw new BridgeError("invalidRequest", 'xai-oauth refresh requires an "oauth" credential');
    }
    return rotateXaiToken({ credential, fetcher: platformFetch, signal, nowMs: Date.now() });
  },
};

export const providerDefinition: ProviderDefinition = {
  id: "xai-oauth",
  displayName: "xAI OAuth",
  supportTier: "excluded",
  connectorTransport: "builtin-xai-oauth",
  authMethods: ["device"],
  credentialKinds: ["oauth"],
  productKind: "quota",
  sourceKind: "privateApi",
  authorizationBasis: "subscriptionOAuth",
  declaredUnit: "unknown",
  declaredWindows: ["weekly","monthly"],
  pollingPolicy: "notPolled",
  loginFields: [],
  ompDerived: true,
};
