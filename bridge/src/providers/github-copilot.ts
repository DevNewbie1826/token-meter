/**
 * GitHub Copilot auth and usage.
 *
 * Usage reader: unchanged upstream copy
 * `packages/ai/src/usage/github-copilot.ts` through `fetchUpstreamUsage`.
 * Login stays ours from OMP d720e81fb747132f0b6c6c0f44eafc887552ec7f:
 * official Copilot CLI OAuth app, form-encoded device/token requests, OAuth
 * headers and cadence. OAuth uses refresh ?? access directly, including former
 * OpenCode-app tokens; no expiry-triggered exchange or forced migration. Newly
 * minted tokens double as access/refresh, with the existing ten-year expiry
 * and enterprise identity. Enterprise login uses inputs.enterpriseHost.
 * Login waits and requests retain the existing abortable cadence/race and
 * injected clock/sleep seams. No OMP runtime or shared credential-store
 * dependency.
 */

import type { ProviderDefinition } from "./definition";
import { scheduler } from "node:timers/promises";
import type { UpstreamReader } from "#upstream/usage";
import { githubCopilotUsageProvider } from "#upstream/usage/github-copilot";
import { verificationUriWithUserCode } from "../auth/device";
import { fetchUpstreamUsage } from "../connectors/upstream";
import type { LimitCall } from "../connectors/upstream";
import { callProviderHttp } from "../connectors/provider-http";
import type { Fetcher } from "../connectors/provider-http";
import type { AuthEvents, AuthMethod, AuthModule, ConnectorModule, LoginInputs, LoginResult } from "../dispatch";
import { BridgeError, isRecord } from "../protocol";
import type { BridgeCredential, BridgeRequest, OAuthCredential } from "../protocol";

const PROVIDER_ID = "github-copilot";
const CONNECTOR_VERSION = "github-copilot-1";

/** Official Copilot CLI OAuth app; existing credentials keep their original clientId. */
const CLIENT_ID = "Ov23ctDVkRmgkPke0Mmm";

const DEVICE_SCOPE = "read:user";
const DEVICE_CODE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";
const PUBLIC_GITHUB_HOSTS = new Set(["api.github.com", "github.com", "www.github.com"]);

// OMP pollForGitHubAccessToken cadence constants.
const POLL_INTERVAL_FLOOR_MS = 1000;
const POLL_INTERVAL_SCALE_MS = 1000;
const INITIAL_POLL_INTERVAL_MULTIPLIER = 1.2;
const SLOW_DOWN_POLL_INTERVAL_MULTIPLIER = 1.4;
const SLOW_DOWN_INTERVAL_INCREMENT_MS = 5 * POLL_INTERVAL_SCALE_MS;
const DEVICE_FLOW_TIMEOUT_MESSAGE = "Device flow timed out";
const DEVICE_FLOW_SLOW_DOWN_TIMEOUT_MESSAGE =
  "Device flow timed out after one or more slow_down responses. This is often caused by clock drift in WSL or VM environments. Please sync or restart the VM clock and try again.";
/** OMP FAR_FUTURE_MS: GitHub OAuth tokens are long-lived (10 years). */
const FAR_FUTURE_MS = 10 * 365.25 * 24 * 60 * 60 * 1000;

const OAUTH_HEADERS: Readonly<Record<string, string>> = {
  Accept: "application/json",
  "Content-Type": "application/x-www-form-urlencoded",
  "User-Agent": "copilot-developer-action/0.0.1",
};

export type GitHubCopilotLoginDeps = {
  readonly fetcher?: Fetcher;
  /** Injectable clock; defaults to Date.now (OMP Date.now). */
  readonly now?: () => number;
  /** Injectable sleep; defaults to the abortable node scheduler wait (OMP scheduler.wait). */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

const ENDPOINT_LABEL = "GitHub Copilot usage";

/** What one refresh has seen. */
type Seen = {
  /** Whether the quota address took this key, or does not serve it at all. */
  quota?: "served" | "refused";
  billing: boolean;
};

/**
 * Billing takes the place of a quota address that does not serve the key.
 * Beside one that only failed, the quota stays a limit that could not be read.
 * One that took the key has proved the login: billing only adds then, and of
 * its failures only a waiting time counts. Billing needs the login name, so
 * that lookup belongs to it.
 */
const QUOTA_ANSWER_FIELDS = ["copilot_plan", "quota_reset_date", "quota_snapshots"] as const;
const BILLING_ANSWER_FIELDS = ["timePeriod", "usageItems", "user"] as const;
const LOGIN_ANSWER_FIELDS = ["login"] as const;

function limitCallFor(seen: Seen): (url: string) => LimitCall {
  return (url) => {
    if (url.endsWith("/copilot_internal/user")) return { limit: "quota", answerFields: QUOTA_ANSWER_FIELDS };
    if (seen.quota === "served") {
      return { ends: [429], answerFields: [...BILLING_ANSWER_FIELDS, ...LOGIN_ANSWER_FIELDS] };
    }
    if (!url.endsWith("/user")) {
      return {
        limit: "billing",
        answerFields: BILLING_ANSWER_FIELDS,
        ...(seen.quota === "refused" ? { insteadOf: "quota" } : {}),
      };
    }
    return {
      limit: "billing",
      answerFields: LOGIN_ANSWER_FIELDS,
      problem: (answer) => (isRecord(answer) && typeof answer["login"] === "string" ? undefined : "malformedPayload"),
    };
  };
}

/** Usage of the current month as the billing address states it, gross or net. */
function measuredItems(answer: unknown): Readonly<Record<string, unknown>>[] {
  if (!isRecord(answer) || !Array.isArray(answer["usageItems"])) return [];
  return answer["usageItems"].flatMap((item: unknown) => {
    if (!isRecord(item)) return [];
    const grossQuantity = [item["grossQuantity"], item["netQuantity"]].find((value) => typeof value === "number" && Number.isFinite(value));
    return grossQuantity === undefined ? [] : [{ ...item, sku: typeof item["sku"] === "string" ? item["sku"] : "Copilot Premium Request", grossQuantity }];
  });
}

/**
 * The quota address knows every limit with its reset, so it is asked first,
 * for an API key too. Billing only knows what was used in a month: it is asked
 * when no limit came, and a silent quota address leaves it half of the time.
 */
function copilotReader(seen: Seen, timeMs: number): UpstreamReader {
  const { id } = githubCopilotUsageProvider;
  return {
    id,
    async fetchUsage(params, context) {
      const { apiKey } = params.credential;
      const quota = await githubCopilotUsageProvider.fetchUsage(
        apiKey === undefined ? params : { ...params, credential: { type: "oauth", accessToken: apiKey } },
        {
          ...context,
          fetch: async (target, init) => {
            // The login name is not shown.
            if (!String(target).endsWith("/copilot_internal/user")) return new Response(null, { status: 404 });
            const response = await context.fetch(target, apiKey === undefined ? init : {
              ...init, signal: AbortSignal.any([...(init?.signal ? [init.signal] : []), AbortSignal.timeout(Math.max(1, timeMs / 2))]),
            });
            if (response.ok) seen.quota = "served";
            else if ([401, 403, 404].includes(response.status)) seen.quota = "refused";
            return response;
          },
        },
      ).catch(() => null);
      // An unlimited quota is a row without amounts: no limit to show.
      const limits = quota?.limits.filter(({ amount }) => amount.used !== undefined || amount.limit !== undefined) ?? [];
      if (apiKey === undefined || limits.length > 0) return quota && { limits };

      let items: ReturnType<typeof measuredItems> = [];
      const billing = await githubCopilotUsageProvider.fetchUsage(params, {
        ...context,
        fetch: async (target, init) => {
          if (String(target).endsWith("/copilot_internal/user")) return new Response(null, { status: 404 });
          const response = await context.fetch(target, init);
          if (!response.ok || !String(target).includes("/settings/billing/")) return response;
          const answer: unknown = await response.json().catch(() => undefined);
          items = measuredItems(answer);
          if (!isRecord(answer) || items.length === 0) return new Response(null, { status: 404 });
          return Response.json({ ...answer, timePeriod: answer["timePeriod"] ?? {}, usageItems: items });
        },
      }).catch(() => null);
      if (billing === null) return quota && { limits };
      seen.billing = true;
      // Upstream adds a total of 0 when no item belongs to it.
      const total = items.some(({ sku }) => String(sku).includes("Premium"));
      return {
        limits: billing.limits.filter((limit) => total || limit.id !== "copilot:premium")
          .map((limit) => ({ ...limit, label: `${limit.label} (monthly)` })),
      };
    },
  };
}

function oauthRequest(request: BridgeRequest, credential: OAuthCredential): {
  readonly request: BridgeRequest;
  readonly credentialFields?: { readonly enterpriseUrl: string };
} {
  const token = credential.oauth.refresh ?? credential.oauth.access;
  if (token === "") {
    throw new BridgeError("missingCredential", "github-copilot oauth credential carries no GitHub token");
  }
  const enterpriseUrl = credential.oauth.identity?.["enterpriseUrl"]?.trim();
  const nextCredential: OAuthCredential = {
    ...credential,
    oauth: { ...credential.oauth, access: token },
  };
  return {
    request: { ...request, credential: nextCredential },
    ...(enterpriseUrl ? { credentialFields: { enterpriseUrl } } : {}),
  };
}

export const githubCopilotConnector: ConnectorModule = {
  providerId: PROVIDER_ID,
  connectorVersion: CONNECTOR_VERSION,
  async fetchUsage(input) {
    if (input.request.providerId !== PROVIDER_ID) {
      throw new BridgeError("invalidProvider", `unsupported provider: ${input.request.providerId}`);
    }
    const credential = input.request.credential;
    if (credential === undefined) {
      throw new BridgeError("missingCredential", "github-copilot usage requires a credential");
    }
    const oauth = credential.kind === "oauth" ? oauthRequest(input.request, credential) : undefined;
    const seen: Seen = { billing: false };
    const response = await fetchUpstreamUsage({
      reader: copilotReader(seen, input.request.deadlineAtMs - input.nowMs),
      request: oauth?.request ?? input.request,
      fetcher: input.fetcher,
      nowMs: input.nowMs,
      connectorVersion: CONNECTOR_VERSION,
      sourceKind: "privateApi",
      endpointLabel: ENDPOINT_LABEL,
      ...(oauth?.credentialFields === undefined ? {} : { credentialFields: oauth.credentialFields }),
      limitCall: limitCallFor(seen),
    });
    // What was used in a month is not a quota.
    return seen.billing
      ? { ...response, report: { ...response.report, productKind: "billingUsage", sourceKind: "documentedApi" } }
      : response;
  },
};

export async function loginGitHubCopilot(
  method: AuthMethod,
  inputs: LoginInputs,
  events: AuthEvents,
  signal: AbortSignal,
  deps: GitHubCopilotLoginDeps = {},
): Promise<LoginResult> {
  if (signal.aborted) {
    throw cancelled();
  }
  if (method === "apiKey") {
    return loginApiKey(inputs, events, signal);
  }
  if (method === "device") {
    return await loginDevice(inputs, events, signal, deps).catch(error => remapDeviceError(error, signal));
  }
  throw new BridgeError("invalidRequest", "GitHub Copilot supports apiKey and device login only");
}

/** A timeout under an aborted login signal is a cancellation (OMP LoginCancelledError). */
function remapDeviceError(error: unknown, signal: AbortSignal): never {
  if (error instanceof BridgeError && error.kind === "timeout" && signal.aborted) {
    throw cancelled();
  }
  throw error;
}

export const githubCopilotAuth: AuthModule = {
  providerId: PROVIDER_ID,
  methods: ["apiKey", "device"],
  login: loginGitHubCopilot,
};

function loginApiKey(inputs: LoginInputs, events: AuthEvents, signal: AbortSignal): LoginResult {
  events.onEvent({
    type: "pasteHint",
    detail: "Copilot 권한이 있는 GitHub 개인 액세스 토큰을 입력해 주세요.",
  });
  if (signal.aborted) {
    throw cancelled();
  }
  const secret = inputs.apiKey?.trim() ?? "";
  if (secret === "") {
    throw new BridgeError("invalidRequest", "GitHub Copilot API key is required");
  }
  return { credential: { kind: "bearer", secret } };
}

// ---------------------------------------------------------------------------
// Device login (OMP loginGitHubCopilot + pollForGitHubAccessToken)
// ---------------------------------------------------------------------------

type GitHubDeviceCode = {
  readonly deviceCode: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly interval: number;
  readonly expiresIn: number;
};

async function loginDevice(
  inputs: LoginInputs,
  events: AuthEvents,
  signal: AbortSignal,
  deps: GitHubCopilotLoginDeps,
): Promise<LoginResult> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? defaultCopilotSleep;
  const domain = resolveGitHubDomain(inputs.enterpriseHost);

  const device = await awaitGitHubDeviceStep(
    requestDeviceCode(domain, deps.fetcher ?? platformFetch, signal),
    signal,
  );
  events.onEvent({
    type: "openUrl",
    url: verificationUriWithUserCode(device.verificationUri, device.userCode),
  });
  events.onEvent({ type: "code", code: device.userCode, verificationUrl: device.verificationUri });
  events.onEvent({ type: "waiting", detail: `Enter code: ${device.userCode}` });

  const accessToken = await pollForGitHubAccessToken({ device, domain, now, sleep, signal, fetcher: deps.fetcher ?? platformFetch });

  // OMP credentials: the GitHub token doubles as refresh, far-future expiry,
  // and the normalized enterprise domain rides the identity.
  const identity: Record<string, string> = {};
  if (domain !== "github.com") {
    identity["enterpriseUrl"] = domain;
  }
  return {
    credential: {
      kind: "oauth",
      secret: accessToken,
      oauth: {
        access: accessToken,
        refresh: accessToken,
        expiresAtMs: now() + FAR_FUTURE_MS,
        clientId: CLIENT_ID,
        ...(Object.keys(identity).length > 0 ? { identity } : {}),
      },
    },
  };
}

/** OMP default sleep: the abortable node scheduler wait. */
const defaultCopilotSleep = async (ms: number, signal?: AbortSignal): Promise<void> => {
  await scheduler.wait(ms, signal === undefined ? undefined : { signal });
};

/**
 * OMP pollForGitHubAccessToken, verbatim cadence: wait first at
 * ceil(interval * multiplier) capped by the remaining deadline, then poll;
 * pending continues, slow_down re-times the interval, terminal errors fail.
 */
async function pollForGitHubAccessToken(input: {
  readonly device: GitHubDeviceCode;
  readonly domain: string;
  readonly now: () => number;
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly signal: AbortSignal;
  readonly fetcher: Fetcher;
}): Promise<string> {
  const { device, now, sleep, signal, fetcher } = input;
  const urls = getUrls(input.domain);
  const deadline = now() + device.expiresIn * 1000;
  let intervalMs = Math.max(POLL_INTERVAL_FLOOR_MS, Math.floor(device.interval * POLL_INTERVAL_SCALE_MS));
  let intervalMultiplier = INITIAL_POLL_INTERVAL_MULTIPLIER;
  let slowDownResponses = 0;

  while (now() < deadline) {
    if (signal.aborted) {
      throw cancelled();
    }

    const remainingMs = deadline - now();
    const waitMs = Math.min(Math.ceil(intervalMs * intervalMultiplier), remainingMs);
    try {
      await sleep(waitMs, signal);
    } catch {
      throw cancelled();
    }

    const raw = await awaitGitHubDeviceStep(
      pollDeviceToken(urls.accessTokenUrl, device.deviceCode, fetcher, signal),
      signal,
    );
    if (isRecord(raw) && typeof raw["access_token"] === "string") {
      return raw["access_token"];
    }
    if (isRecord(raw) && typeof raw["error"] === "string") {
      const errorCode = raw["error"];
      if (errorCode === "authorization_pending") {
        continue;
      }
      if (errorCode === "slow_down") {
        slowDownResponses += 1;
        const interval = raw["interval"];
        intervalMs =
          typeof interval === "number" && interval > 0
            ? Math.max(POLL_INTERVAL_FLOOR_MS, interval * POLL_INTERVAL_SCALE_MS)
            : Math.max(POLL_INTERVAL_FLOOR_MS, intervalMs + SLOW_DOWN_INTERVAL_INCREMENT_MS);
        intervalMultiplier = SLOW_DOWN_POLL_INTERVAL_MULTIPLIER;
        continue;
      }
      const description = typeof raw["error_description"] === "string" ? raw["error_description"] : "";
      const descriptionSuffix = description !== "" ? `: ${description}` : "";
      throw new BridgeError("authRequired", `Device flow failed: ${errorCode}${descriptionSuffix}`);
    }
    throw new BridgeError("malformedPayload", "Invalid device token response");
  }

  throw new BridgeError(
    "timeout",
    slowDownResponses > 0 ? DEVICE_FLOW_SLOW_DOWN_TIMEOUT_MESSAGE : DEVICE_FLOW_TIMEOUT_MESSAGE,
  );
}

function getUrls(domain: string): { deviceCodeUrl: string; accessTokenUrl: string } {
  return {
    deviceCodeUrl: `https://${domain}/login/device/code`,
    accessTokenUrl: `https://${domain}/login/oauth/access_token`,
  };
}

async function requestDeviceCode(domain: string, fetcher: Fetcher, signal: AbortSignal): Promise<GitHubDeviceCode> {
  const response = await callProviderHttp({
    call: {
      url: getUrls(domain).deviceCodeUrl,
      method: "POST",
      headers: { ...OAUTH_HEADERS },
      body: new URLSearchParams({ client_id: CLIENT_ID, scope: DEVICE_SCOPE }).toString(),
    },
    fetcher,
    signal,
    endpointLabel: "GitHub device code",
  });
  return parseDeviceCodeResponse(await response.json());
}

function parseDeviceCodeResponse(data: unknown): GitHubDeviceCode {
  if (!isRecord(data)) {
    throw new BridgeError("malformedPayload", "Invalid device code response");
  }
  const deviceCode = data["device_code"];
  const userCode = data["user_code"];
  const verificationUri = data["verification_uri"];
  const interval = data["interval"];
  const expiresIn = data["expires_in"];
  if (
    typeof deviceCode !== "string" ||
    typeof userCode !== "string" ||
    typeof verificationUri !== "string" ||
    typeof interval !== "number" ||
    typeof expiresIn !== "number"
  ) {
    throw new BridgeError("malformedPayload", "Invalid device code response fields");
  }
  return { deviceCode, userCode, verificationUri, interval, expiresIn };
}

async function pollDeviceToken(
  accessTokenUrl: string,
  deviceCode: string,
  fetcher: Fetcher,
  signal: AbortSignal,
): Promise<unknown> {
  const response = await callProviderHttp({
    call: {
      url: accessTokenUrl,
      method: "POST",
      headers: { ...OAUTH_HEADERS },
      body: new URLSearchParams({
        client_id: CLIENT_ID,
        device_code: deviceCode,
        grant_type: DEVICE_CODE_GRANT_TYPE,
      }).toString(),
    },
    fetcher,
    signal,
    endpointLabel: "GitHub device token",
  });
  return await response.json();
}

/**
 * `normalizeDomain` from packages/catalog/src/wire/github-copilot.ts @ 8500092.
 * Enterprise host is optional; blank input is github.com.
 */
function resolveGitHubDomain(enterpriseHost: string | undefined): string {
  const trimmed = enterpriseHost?.trim() ?? "";
  if (trimmed === "") {
    return "github.com";
  }
  const normalized = normalizeDomain(trimmed);
  if (normalized === null) {
    throw new BridgeError("invalidRequest", "Invalid GitHub Enterprise URL/domain");
  }
  return isPublicGitHubHost(normalized) ? "github.com" : normalized;
}

function normalizeDomain(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const url = trimmed.includes("://") ? new URL(trimmed) : new URL(`https://${trimmed}`);
    return url.hostname;
  } catch {
    return null;
  }
}

function isPublicGitHubHost(host: string): boolean {
  return PUBLIC_GITHUB_HOSTS.has(host.trim().toLowerCase());
}

function cancelled(): BridgeError {
  return new BridgeError("timeout", "GitHub Copilot login was cancelled");
}

/**
 * A fetch implementation is expected to honor AbortSignal, but the login
 * session must still settle when an upstream runtime leaves a fetch promise
 * pending after abort. Keep a rejection handler attached to the operation so
 * a late failure is consumed after the deadline wins.
 */
function awaitGitHubDeviceStep<T>(
  operation: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    void operation.catch(() => {});
    return Promise.reject(cancelled());
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      reject(cancelled());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    operation.then(
      value => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      error => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

const platformFetch: Fetcher = (url, init) => fetch(url, init);

export const providerDefinition: ProviderDefinition = {
  id: "github-copilot",
  displayName: "GitHub Copilot",
  supportTier: "supported",
  connectorTransport: "builtin-github-billing",
  authMethods: ["apiKey","device"],
  credentialKinds: ["bearer","apiKey"],
  productKind: "billingUsage",
  sourceKind: "documentedApi",
  authorizationBasis: "documentedUserBilling",
  declaredUnit: "requests",
  declaredWindows: ["monthly"],
  pollingPolicy: "authorizedDefault",
  loginFields: [{"method":"device","kind":"enterpriseHost","isOptional":true,"isSecure":false,"isMultiline":false}],
  ompDerived: true,
};
