/**
 * Anthropic (Claude Pro/Max subscription) provider.
 *
 * Usage is the unchanged upstream reader packages/ai/src/usage/claude.ts at
 * the pin in bridge/upstream/pin.json, connected through the shared adapter
 * in ../connectors/upstream.ts: one GET to /api/oauth/usage. The copy's
 * reset-credit, profile and fast-mode calls carry no limit and are not asked.
 *
 * Browser login and token refresh stay ours, hand-ported from the pinned
 * oh-my-pi checkout @ 8500092296621a6826b7136e840f8a59ea338958:
 * - packages/ai/src/registry/oauth/anthropic.ts        (browser OAuth login + refresh)
 * Authentication fingerprints updated from d720e81fb747132f0b6c6c0f44eafc887552ec7f:
 * - packages/catalog/src/compat/rules/auth/anthropic.kdl (refresh header template)
 * - packages/ai/src/registry/engine/refresh.ts          (SDK template substitution)
 * - packages/ai/src/providers/claude-code-fingerprint.ts (CLI 2.1.257, SDK 0.112.1)
 *
 * Login: PKCE + state against https://claude.ai/oauth/authorize with the
 * base64-embedded client id 9d1c250a-e61b-44d9-88ed-5944d1962f5e and CC's
 * subscription scopes, loopback callback on 127.0.0.1:54545 (/callback),
 * JSON code exchange at https://api.anthropic.com/v1/oauth/token
 * (Content-Type only — CC omits Accept on OAuth token requests), the
 * code#state fragment split, expiry = now + expires_in - 5min, and
 * best-effort identity via https://api.anthropic.com/api/claude_cli/bootstrap
 * ?entrypoint=cli&model=claude-opus-4-8 when the token response lacks
 * account/email/org.
 *
 * Refresh: POST the stored token URL with {grant_type:refresh_token,
 * client_id, refresh_token} plus the headers CC sends on refresh only
 * (anthropic-beta: oauth-2025-04-20, User-Agent
 * "anthropic-sdk-typescript/0.112.1 userOAuthProvider"); missing
 * refresh_token keeps the old one; org identity is never rewritten. A 200
 * answer without a usable access_token is upstreamError (the service did not
 * refuse), and a replacement refresh_token it carried stays on the stored
 * credential.
 *
 * Deviations kept from the OMP auth sources (with reasons):
 * - Caller cancellation is rechecked after best-effort bootstrap enrichment:
 *   an aborted login must not return a successful credential.
 * - OMP validates only the JSON parse of the token response; this port also
 *   rejects a missing/empty access_token (malformedPayload) — without it the
 *   returned credential would be unusable.
 * - OMP's interactive paste-code fallback (onManualCodeInput racing the
 *   callback server) is ported onto the duplex AuthEvents.requestInput
 *   channel — a pasteHint event still carries the instruction, and the paste
 *   itself never touches a tty. The loopback binds a single 127.0.0.1
 *   listener (see ../auth/loopback.ts) instead of OMP's dual-stack
 *   localhost + oauth.html page.
 * - Per-request 30s OMP timeouts are combined with the caller's AbortSignal
 *   (the bridge contract requires honoring it); pre-rotation fires when
 *   expiresAtMs is missing or within 60s of now, and a 401 mid-flow rotates
 *   once and retries once (bridge common rules). A successful rotation is
 *   never dropped: when the subsequent usage work fails, the BridgeError
 *   carries refreshedCredential so the caller persists the rotated bundle
 *   before surfacing the error (Anthropic burns the old refresh token).
 * - OMP stores expires as Date.now()-based; the connector path uses the
 *   request's nowMs so rotation timestamps stay deterministic.
 */

import type { ProviderDefinition } from "./definition";
import { defaultBrowserOpener, openInBrowser } from "../auth/open-browser";
import type { BrowserOpener } from "../auth/open-browser";
import { CallbackCancelledError, CallbackFailedError, generateCallbackState, startLoopbackCallback } from "../auth/loopback";
import type { LoopbackCallbackHandle } from "../auth/loopback";
import { durableRotation, rethrowWithRefreshedCredential, waitForCallbackOrManualPaste } from "../auth/refresh";
import { generatePKCE } from "../auth/pkce";
import { callProviderHttp } from "../connectors/provider-http";
import type { Fetcher } from "../connectors/provider-http";
import { fetchUpstreamUsage } from "../connectors/upstream";
import type { LimitCall } from "../connectors/upstream";
import type { AuthEvents, AuthMethod, AuthModule, ConnectorModule, LoginInputs, LoginResult } from "../dispatch";
import { BridgeError, isRecord } from "../protocol";
import type { BridgeCredential, BridgeErrorKind, BridgeRequest, BridgeSuccessResponse, OAuthCredential } from "../protocol";
import { claudeUsageProvider, parseClaudeUsagePayload } from "#upstream/usage/claude";
import type { UpstreamCredential } from "#upstream/usage";

// ---------------------------------------------------------------------------
// Shared constants (OMP registry/oauth/anthropic.ts + usage/claude.ts)
// ---------------------------------------------------------------------------

const PROVIDER_ID = "anthropic";
const CONNECTOR_VERSION = "anthropic-1";

/** OMP decodes the embedded client id the same way: atob(CLIENT_ID_B64). */
const decode = (value: string): string => atob(value);
const CLIENT_ID = decode("OWQxYzI1MGEtZTYxYi00NGQ5LTg4ZWQtNTk0NGQxOTYyZjVl");

const AUTHORIZE_URL = "https://claude.ai/oauth/authorize";
const TOKEN_URL = "https://api.anthropic.com/v1/oauth/token";
const BOOTSTRAP_URL = "https://api.anthropic.com/api/claude_cli/bootstrap";

// Scopes required for direct OAuth-token inference (user:inference) plus
// account/session management (OMP comment: the claude.ai endpoint is required
// for direct inference access).
const SCOPES =
  "org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload";

const CALLBACK_PORT = 54545;
const CALLBACK_PATH = "/callback";
const CLAUDE_CODE_VERSION = "2.1.257";
const BOOTSTRAP_MODEL = "claude-opus-4-8";
/** OMP per-request timeout (postJson / fetchBootstrapIdentity). */
const REQUEST_TIMEOUT_MS = 30_000;
/** OMP expires = now + expires_in - 5min safety margin. */
const EXPIRY_SAFETY_MARGIN_MS = 5 * 60 * 1000;
/** Bridge common rule: rotate when the token expires within 60s. */
const PRE_ROTATE_WINDOW_MS = 60_000;

const REFRESH_USER_AGENT = "anthropic-sdk-typescript/0.112.1 userOAuthProvider";
const REFRESH_BETA = "oauth-2025-04-20";

const BROWSER_PASTE_HINT =
  "브라우저에서 로그인을 마쳐 주세요. 브라우저가 이 Mac에 연결되지 않으면 최종 주소 전체를 붙여넣어 주세요.";

// Shared small helpers (OMP pi-catalog toNumber).

function toNumber(value: unknown): number | undefined {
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

function recordField(data: unknown, field: string): unknown {
  return isRecord(data) ? data[field] : undefined;
}

function nonEmptyField(data: unknown, field: string): string | undefined {
  const value = recordField(data, field);
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

// ---------------------------------------------------------------------------
// Token rotation (OMP refreshAnthropicToken)
// ---------------------------------------------------------------------------

function canRotate(credential: OAuthCredential): boolean {
  return (
    credential.oauth.refresh !== undefined &&
    credential.oauth.refreshEndpoint !== undefined &&
    credential.oauth.clientId !== undefined
  );
}

function needsPreRotation(credential: OAuthCredential, nowMs: number): boolean {
  const expiresAtMs = credential.oauth.expiresAtMs;
  return (expiresAtMs === undefined || expiresAtMs - nowMs <= PRE_ROTATE_WINDOW_MS) && canRotate(credential);
}

/**
 * OMP refreshAnthropicToken: JSON refresh_token grant with CC's refresh-only
 * headers. Org identity is deliberately never rewritten (OMP comment: the org
 * a credential is scoped to is fixed at login).
 */
async function exchangeAnthropicToken(
  credential: OAuthCredential,
  fetcher: Fetcher,
  signal: AbortSignal,
  nowMs: number,
): Promise<OAuthCredential> {
  const oauth = credential.oauth;
  // Destructured so the canRotate guarantees narrow the locals for the body.
  const refreshToken = oauth.refresh;
  const refreshEndpoint = oauth.refreshEndpoint;
  const clientId = oauth.clientId;
  if (refreshToken === undefined || refreshEndpoint === undefined || clientId === undefined) {
    throw new BridgeError("authRequired", "Anthropic token rotation requires a refresh token, refresh endpoint, and client id");
  }
  const response = await callProviderHttp({
    call: {
      url: refreshEndpoint,
      method: "POST",
      // CC sends these on refresh but not on the initial code exchange.
      headers: {
        "anthropic-beta": REFRESH_BETA,
        "User-Agent": REFRESH_USER_AGENT,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: refreshToken,
      }),
    },
    fetcher,
    signal,
    endpointLabel: "Anthropic token refresh",
  });
  const data = await response.json();
  if (!isRecord(data)) {
    throw new BridgeError("upstreamError", "Anthropic token refresh returned a non-object body");
  }
  const access = nonEmptyField(data, "access_token");
  if (access === undefined) {
    const issuedRefresh = nonEmptyField(data, "refresh_token");
    const message = "Anthropic token refresh returned no usable access token";
    if (issuedRefresh === undefined) {
      throw new BridgeError("upstreamError", message);
    }
    // The service answered 200 and issued a replacement refresh token: keep
    // it on the stored credential so the next refresh uses it, not the old one.
    throw new BridgeError("upstreamError", message, {
      refreshedCredential: {
        kind: "oauth",
        secret: credential.secret,
        oauth: {
          access: oauth.access,
          refresh: issuedRefresh,
          ...(oauth.expiresAtMs !== undefined ? { expiresAtMs: oauth.expiresAtMs } : {}),
          refreshEndpoint,
          clientId,
          ...(oauth.identity !== undefined ? { identity: oauth.identity } : {}),
        },
      },
    });
  }
  const rotatedRefresh = nonEmptyField(data, "refresh_token") ?? refreshToken;
  const expiresIn = toNumber(recordField(data, "expires_in"));
  const expiresAtMs =
    expiresIn !== undefined ? nowMs + expiresIn * 1000 - EXPIRY_SAFETY_MARGIN_MS : oauth.expiresAtMs;
  return {
    kind: "oauth",
    secret: access,
    oauth: {
      access,
      refresh: rotatedRefresh,
      ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
      refreshEndpoint,
      clientId,
      ...(oauth.identity !== undefined ? { identity: oauth.identity } : {}),
    },
  };
}

const rotateAnthropicToken = durableRotation(exchangeAnthropicToken);

/** AuthModule.refresh entry point (tests inject the fetcher). */
export async function refreshAnthropicCredential(
  credential: BridgeCredential,
  fetcher: Fetcher,
  signal: AbortSignal,
): Promise<BridgeCredential> {
  if (credential.kind !== "oauth") {
    throw new BridgeError("invalidRequest", "Anthropic token refresh requires an OAuth credential");
  }
  return await rotateAnthropicToken(credential, fetcher, signal, Date.now());
}

// ---------------------------------------------------------------------------
// Usage connector (unchanged upstream packages/ai/src/usage/claude.ts)
// ---------------------------------------------------------------------------

export type AnthropicUsageInput = {
  readonly request: BridgeRequest;
  readonly fetcher: Fetcher;
  readonly nowMs: number;
};

const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";

/** Limits come from the plain usage answer; the reset, profile and fast-mode calls are not asked. */
function limitCall(url: string): LimitCall | undefined {
  return url === USAGE_URL ? { limit: "usage", problem: usageProblem } : undefined;
}

/** A good answer in which the reader finds no limit. */
function usageProblem(answer: unknown): BridgeErrorKind | undefined {
  return isRecord(answer) && parseClaudeUsagePayload(answer) === null ? "noData" : undefined;
}

/** Identity labels the reader uses for metadata and reset-org lookup, never wire fields. */
function credentialFields(credential: OAuthCredential): Partial<UpstreamCredential> {
  const identity = credential.oauth.identity;
  if (identity === undefined) {
    return {};
  }
  const accountId = nonEmptyField(identity, "accountId");
  const email = nonEmptyField(identity, "email");
  const orgId = nonEmptyField(identity, "orgId");
  return {
    ...(accountId !== undefined ? { accountId } : {}),
    ...(email !== undefined ? { email } : {}),
    ...(orgId !== undefined ? { orgId } : {}),
  };
}

async function fetchUsageOnce(
  request: BridgeRequest,
  fetcher: Fetcher,
  nowMs: number,
  effective?: OAuthCredential,
  signal?: AbortSignal,
): Promise<BridgeSuccessResponse> {
  return await fetchUpstreamUsage({
    reader: claudeUsageProvider,
    request: effective === undefined ? request : { ...request, credential: effective },
    fetcher,
    nowMs,
    connectorVersion: CONNECTOR_VERSION,
    sourceKind: "privateApi",
    endpointLabel: "Anthropic usage",
    ...(signal === undefined ? {} : { signal }),
    ...(effective === undefined ? {} : { credentialFields: credentialFields(effective) }),
    limitCall,
  });
}

export async function fetchAnthropicUsage(input: AnthropicUsageInput): Promise<BridgeSuccessResponse> {
  const { request, fetcher, nowMs } = input;
  const credential = request.credential;
  if (request.providerId !== PROVIDER_ID || credential?.kind !== "oauth") {
    // The shared adapter owns provider, missing-credential and refused-login errors.
    return await fetchUsageOnce(request, fetcher, nowMs);
  }
  const signal = AbortSignal.timeout(Math.max(1, request.deadlineAtMs - nowMs));

  let effective = credential;
  let rotated: OAuthCredential | undefined;
  try {
    if (needsPreRotation(credential, nowMs)) {
      effective = await rotateAnthropicToken(credential, fetcher, signal, nowMs);
      rotated = effective;
    }

    let response: BridgeSuccessResponse;
    try {
      response = await fetchUsageOnce(request, fetcher, nowMs, effective, signal);
    } catch (error) {
      // 401 mid-flow: rotate once and retry once (bridge common rule).
      if (error instanceof BridgeError && error.kind === "authRequired" && rotated === undefined && canRotate(effective)) {
        effective = await rotateAnthropicToken(effective, fetcher, signal, nowMs);
        rotated = effective;
        response = await fetchUsageOnce(request, fetcher, nowMs, effective, signal);
      } else {
        throw error;
      }
    }

    return rotated !== undefined ? { ...response, refreshedCredential: rotated } : response;
  } catch (error) {
    // Rotation durability: a rotated token must reach the caller even when
    // the subsequent usage work fails — Anthropic burns the old refresh
    // token on rotation, so dropping it would strand the credential.
    throw rethrowWithRefreshedCredential(error, rotated);
  }
}

export const anthropicConnector: ConnectorModule = {
  providerId: PROVIDER_ID,
  connectorVersion: CONNECTOR_VERSION,
  fetchUsage: fetchAnthropicUsage,
};

// ---------------------------------------------------------------------------
// Auth module (OMP packages/ai/src/registry/oauth/anthropic.ts)
// ---------------------------------------------------------------------------

/** Field values may be explicitly undefined (OMP optional-identity shape). */
interface AnthropicIdentity {
  readonly accountId?: string | undefined;
  readonly email?: string | undefined;
  readonly orgId?: string | undefined;
  readonly orgName?: string | undefined;
}

/**
 * OMP exchangeToken's `#`-fragment split: a pasted code can carry the real
 * state after a "#" (loopback codes never do, but the boundary is ported).
 */
function splitCodeFragment(code: string, state: string): { code: string; state: string } {
  const codeFragmentIndex = code.indexOf("#");
  if (codeFragmentIndex < 0) {
    return { code, state };
  }
  const exchangeCode = code.slice(0, codeFragmentIndex);
  const codeFragmentState = code.slice(codeFragmentIndex + 1);
  return { code: exchangeCode, state: codeFragmentState.length > 0 ? codeFragmentState : state };
}

/** OMP extractAccountFromTokenResponse. */
function extractAccountFromTokenResponse(data: Record<string, unknown>): AnthropicIdentity {
  const account = recordField(data, "account");
  const organization = recordField(data, "organization");
  return {
    accountId: nonEmptyField(account, "uuid"),
    email: nonEmptyField(account, "email_address"),
    orgId: nonEmptyField(organization, "uuid"),
    orgName: nonEmptyField(organization, "name"),
  };
}

/**
 * OMP fetchBootstrapIdentity: GET /api/claude_cli/bootstrap?entrypoint=cli
 * &model=claude-opus-4-8 with the claude-code fingerprint headers. Failures
 * are swallowed — identity is best-effort (OMP resolveAccountIdentity catch).
 */
async function fetchBootstrapIdentity(
  accessToken: string,
  fetcher: Fetcher,
  signal: AbortSignal,
): Promise<AnthropicIdentity> {
  try {
    const url = `${BOOTSTRAP_URL}?${new URLSearchParams({ entrypoint: "cli", model: BOOTSTRAP_MODEL }).toString()}`;
    const response = await callProviderHttp({
      call: {
        url,
        method: "GET",
        headers: {
          Accept: "application/json, text/plain, */*",
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
          "User-Agent": `claude-code/${CLAUDE_CODE_VERSION}`,
          "anthropic-beta": REFRESH_BETA,
        },
      },
      fetcher,
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
      endpointLabel: "Anthropic bootstrap identity endpoint",
    });
    const data = await response.json();
    const oauthAccount = recordField(data, "oauth_account");
    if (!isRecord(oauthAccount)) {
      return {};
    }
    return {
      accountId: nonEmptyField(oauthAccount, "account_uuid"),
      email: nonEmptyField(oauthAccount, "account_email"),
      orgId: nonEmptyField(oauthAccount, "organization_uuid"),
      orgName: nonEmptyField(oauthAccount, "organization_name"),
    };
  } catch {
    // Deliberately best-effort (OMP swallows bootstrap failures): a missing
    // identity must never fail an otherwise successful login.
    return {};
  }
}

/**
 * OMP resolveAccountIdentity: prefer the token response's account/organization
 * blocks, recover the rest from bootstrap. includeOrg is login-only.
 */
async function resolveAccountIdentity(
  data: Record<string, unknown>,
  accessToken: string,
  fetcher: Fetcher,
  signal: AbortSignal,
  options?: { readonly includeOrg?: boolean },
): Promise<AnthropicIdentity> {
  const identity = extractAccountFromTokenResponse(data);
  const orgSatisfied = options?.includeOrg !== true || identity.orgId !== undefined;
  if (identity.accountId !== undefined && identity.email !== undefined && orgSatisfied) {
    return identity;
  }
  const bootstrap = await fetchBootstrapIdentity(accessToken, fetcher, signal);
  return {
    accountId: identity.accountId ?? bootstrap.accountId,
    email: identity.email ?? bootstrap.email,
    orgId: identity.orgId ?? bootstrap.orgId,
    orgName: identity.orgName ?? bootstrap.orgName,
  };
}

function throwIfLoginCancelled(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new BridgeError("timeout", "Anthropic login cancelled");
  }
}

export type AnthropicLoginDeps = {
  readonly fetcher: Fetcher;
  /** Injectable browser opener; defaults to the macOS `open` spawn. */
  readonly openBrowser?: BrowserOpener;
};

/**
 * OMP AnthropicOAuthFlow + loginAnthropic: PKCE + state browser flow on the
 * claude.ai authorize endpoint, loopback capture, JSON code exchange, then
 * best-effort identity resolution.
 */
export async function loginAnthropic(
  method: AuthMethod,
  inputs: LoginInputs,
  events: AuthEvents,
  signal: AbortSignal,
  deps: AnthropicLoginDeps,
): Promise<LoginResult> {
  if (method !== "browser") {
    throw new BridgeError("invalidRequest", `provider "anthropic" does not offer login method "${method}"`);
  }
  throwIfLoginCancelled(signal);

  const state = generateCallbackState();
  let handle: LoopbackCallbackHandle;
  try {
    handle = await startLoopbackCallback(state, { preferredPort: CALLBACK_PORT, callbackPath: CALLBACK_PATH, signal });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new BridgeError("transport", `unable to start the local Anthropic OAuth callback server: ${message}`);
  }

  try {
    // OMP generateAuthUrl: PKCE pair, then the exact authorize parameter set.
    const pkce = await generatePKCE();
    const authorizeUrl = `${AUTHORIZE_URL}?${new URLSearchParams({
      code: "true",
      client_id: CLIENT_ID,
      response_type: "code",
      redirect_uri: handle.redirectUri,
      scope: SCOPES,
      code_challenge: pkce.challenge,
      code_challenge_method: "S256",
      state,
    }).toString()}`;
    events.onEvent({ type: "openUrl", url: authorizeUrl });
    
    events.onEvent({ type: "pasteHint", detail: BROWSER_PASTE_HINT });
    events.onEvent({ type: "waiting", detail: "Waiting for browser authentication..." });

    let callback: { code: string; state: string };
    try {
      // OMP races the loopback callback against the manual paste channel
      // (onManualCodeInput); the bridge routes the paste through the duplex
      // requestInput channel — never a tty.
      callback = await waitForCallbackOrManualPaste({
        wait: handle.wait,
        expectedState: state,
        requestInput: events.requestInput,
        prompt: { prompt: BROWSER_PASTE_HINT, inputKind: "redirectUrl", sensitive: true },
        signal,
      });
    } catch (error) {
      if (error instanceof CallbackCancelledError) {
        throw new BridgeError(
          "timeout",
          signal.aborted
            ? "Anthropic login cancelled while waiting for the browser callback"
            : "Anthropic login timed out waiting for the browser callback",
        );
      }
      if (error instanceof CallbackFailedError) {
        // The redirect carried our state nonce: a genuine provider-reported
        // authorization failure (e.g. the user denied the consent screen).
        throw new BridgeError("invalidRequest", error.message);
      }
      throw error;
    }
    throwIfLoginCancelled(signal);
    events.onEvent({ type: "waiting", detail: "Exchanging authorization code for tokens..." });

    const exchange = splitCodeFragment(callback.code, callback.state);
    const response = await callProviderHttp({
      call: {
        url: TOKEN_URL,
        method: "POST",
        // No Accept header: CC omits it on OAuth token requests (OMP comment).
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          grant_type: "authorization_code",
          client_id: CLIENT_ID,
          code: exchange.code,
          state: exchange.state,
          redirect_uri: handle.redirectUri,
          code_verifier: pkce.verifier,
        }),
      },
      fetcher: deps.fetcher,
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
      endpointLabel: "Anthropic token exchange endpoint",
    });
    const data = await response.json();
    if (!isRecord(data)) {
      throw new BridgeError("malformedPayload", "Anthropic token response was not a JSON object");
    }
    const access = nonEmptyField(data, "access_token");
    if (access === undefined) {
      throw new BridgeError("malformedPayload", "Anthropic token response missing access token");
    }
    const refresh = nonEmptyField(data, "refresh_token");
    const expiresAtMs = (() => {
      const expiresIn = toNumber(recordField(data, "expires_in"));
      return expiresIn !== undefined ? Date.now() + expiresIn * 1000 - EXPIRY_SAFETY_MARGIN_MS : undefined;
    })();

    const identity = await resolveAccountIdentity(data, access, deps.fetcher, signal, { includeOrg: true });
    throwIfLoginCancelled(signal);
    const identityRecord: Record<string, string> = {};
    if (identity.accountId !== undefined) {
      identityRecord["accountId"] = identity.accountId;
    }
    if (identity.email !== undefined) {
      identityRecord["email"] = identity.email;
    }
    if (identity.orgId !== undefined) {
      identityRecord["orgId"] = identity.orgId;
    }
    if (identity.orgName !== undefined) {
      identityRecord["orgName"] = identity.orgName;
    }
    const accountLabel = identity.email ?? identity.accountId;

    return {
      credential: {
        kind: "oauth",
        secret: access,
        oauth: {
          access,
          ...(refresh !== undefined ? { refresh } : {}),
          ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
          refreshEndpoint: TOKEN_URL,
          clientId: CLIENT_ID,
          ...(Object.keys(identityRecord).length > 0 ? { identity: identityRecord } : {}),
        },
      },
      ...(accountLabel !== undefined ? { accountLabel } : {}),
    };
  } finally {
    handle.stop();
  }
}

const platformAnthropicFetch: Fetcher = (url, init) => fetch(url, init);

export const anthropicAuth: AuthModule = {
  providerId: PROVIDER_ID,
  methods: ["browser"],
  login: (method, inputs, events, signal) => loginAnthropic(method, inputs, events, signal, { fetcher: platformAnthropicFetch }),
  refresh: (credential, signal) => refreshAnthropicCredential(credential, platformAnthropicFetch, signal),
};

export const providerDefinition: ProviderDefinition = {
  id: "anthropic",
  displayName: "Anthropic",
  supportTier: "excluded",
  connectorTransport: "builtin-anthropic",
  authMethods: ["browser"],
  credentialKinds: ["oauth"],
  productKind: "quota",
  sourceKind: "privateApi",
  authorizationBasis: "subscriptionOAuth",
  declaredUnit: "unknown",
  declaredWindows: ["5h","7d","monthly"],
  pollingPolicy: "notPolled",
  loginFields: [],
  ompDerived: true,
};
