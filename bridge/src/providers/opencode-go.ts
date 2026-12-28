/**
 * OpenCode Go usage is read by the unchanged upstream copy
 * packages/ai/src/usage/opencode-go.ts (pin v19.8.15) through the shared
 * upstream adapter. Auth is kept from packages/ai/src/registry/oauth/opencode.ts
 * and packages/ai/src/registry/opencode-go.ts @
 * 8500092296621a6826b7136e840f8a59ea338958.
 *
 * Auth is explicitly not OAuth: open https://opencode.ai/auth and paste the
 * API key. Usage is GET https://opencode.ai/zen/go/v1/usage with Bearer auth.
 */
import type { ProviderDefinition } from "./definition";
import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { AuthEvents, AuthMethod, AuthModule, ConnectorModule, LoginInputs, LoginResult } from "../dispatch";
import { fetchUpstreamUsage } from "../connectors/upstream";
import { BridgeError, isRecord } from "../protocol";
import type { BridgeErrorKind, BridgeSuccessResponse } from "../protocol";
import type { UpstreamReader } from "#upstream/usage";
import { opencodeGoUsageProvider } from "#upstream/usage/opencode-go";

const PROVIDER_ID = "opencode-go";
const CONNECTOR_VERSION = "opencode-go-1";
const AUTH_URL = "https://opencode.ai/auth";

/** Non-secret installation metadata, separate from auth.json and ProviderAccounts. */
function installationId(path: string): string {
  try {
    let contents: string;
    try {
      contents = readFileSync(path, "utf8");
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      const directory = dirname(path);
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const temporary = mkdtempSync(join(directory, ".opencode-install-"));
      try {
        const candidate = join(temporary, "id");
        writeFileSync(candidate, `${randomUUID()}\n`, { flag: "wx", mode: 0o600 });
        try {
          // Publish a complete file without overwriting a concurrent winner.
          // Direct O_EXCL creation at `path` would expose an empty file to readers.
          linkSync(candidate, path);
        } catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
        }
        contents = readFileSync(path, "utf8");
      } finally {
        rmSync(temporary, { recursive: true });
      }
    }
    const id = contents.trim();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
      throw new BridgeError("dependencyUnavailable", "OpenCode installation metadata is invalid");
    }
    return id;
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    // Never leak filesystem paths/content or silently use a per-process identity.
    throw new BridgeError("dependencyUnavailable", "OpenCode installation metadata is unavailable");
  }
}

const WINDOWS = { rolling: "rolling-5h", weekly: "weekly", monthly: "monthly" } as const;

/** Upstream gives nothing for an incomplete answer, as for an empty one. */
function quotaProblem(answer: unknown): BridgeErrorKind | undefined {
  if (!isRecord(answer)) return undefined;
  const usage = isRecord(answer["usage"]) ? answer["usage"] : {};
  const good = Object.keys(WINDOWS).filter((name) => {
    const window = usage[name];
    return isRecord(window) && typeof window["percent"] === "number" && window["percent"] >= 0 && window["percent"] <= 100
      && ["ok", "rate-limited"].includes(String(window["status"])) && typeof window["resetsAt"] === "string" && !Number.isNaN(Date.parse(window["resetsAt"]));
  });
  return good.length === 1 || good.length === 2 ? "partialPayload" : undefined;
}

/**
 * The service can block a limit before it is used up, and says so when it is.
 * The app judges a row by its share alone, so the name says it.
 */
const reader: UpstreamReader = {
  id: opencodeGoUsageProvider.id,
  async fetchUsage(params, context) {
    const blocked = new Set<string>();
    const report = await opencodeGoUsageProvider.fetchUsage(params, {
      ...context,
      fetch: async (target, init) => {
        const response = await context.fetch(target, init);
        const answer: unknown = response.ok ? await response.clone().json().catch(() => undefined) : undefined;
        const usage = isRecord(answer) && isRecord(answer["usage"]) ? answer["usage"] : {};
        for (const [name, id] of Object.entries(WINDOWS)) {
          const window = usage[name];
          if (isRecord(window) && window["status"] === "rate-limited") blocked.add(id);
        }
        return response;
      },
    });
    return report && {
      limits: report.limits.map((limit) => blocked.has(limit.id)
        ? { ...limit, label: `${limit.label} (rate-limited)` } : limit),
    };
  },
};

export const opencodeGoConnector = {
  providerId: PROVIDER_ID,
  connectorVersion: CONNECTOR_VERSION,
  async fetchUsage({ request, fetcher, nowMs, installationIdPath = join(homedir(), "Library", "Application Support", "TokenMeter", "opencode-install-id") }:
    Parameters<ConnectorModule["fetchUsage"]>[0] & { readonly installationIdPath?: string },
  ): Promise<BridgeSuccessResponse> {
    // The installation id is made only for a request this connector accepts.
    if (request.providerId !== PROVIDER_ID) {
      throw new BridgeError("invalidProvider", `unsupported provider: ${request.providerId}`);
    }
    if (request.credential === undefined || request.credential.kind === "none") {
      throw new BridgeError("missingCredential", "OpenCode Go usage requires a credential");
    }
    const session = installationId(installationIdPath);
    return await fetchUpstreamUsage({
      reader,
      request,
      // The copy knows only an id that is new in each process.
      fetcher: (url, init) => {
        const headers = new Headers(init.headers);
        headers.set("x-opencode-session", session);
        return fetcher(url, { ...init, headers });
      },
      nowMs,
      connectorVersion: CONNECTOR_VERSION,
      sourceKind: "firstPartyApi",
      endpointLabel: "OpenCode Go usage",
      limitCall: () => ({ limit: "usage", problem: quotaProblem }),
    }).catch((error: unknown) => {
      // Some limits were good: the person reads why none is shown.
      if (!(error instanceof BridgeError) || error.kind !== "partialPayload") throw error;
      throw new BridgeError("partialPayload", "OpenCode Go usage response was missing or malformed windows");
    });
  },
} satisfies ConnectorModule;

export const opencodeGoAuth: AuthModule = {
  providerId: PROVIDER_ID,
  methods: ["apiKey"],
  async login(method: AuthMethod, inputs: LoginInputs, events: AuthEvents, signal: AbortSignal): Promise<LoginResult> {
    if (signal.aborted) {
      throw new BridgeError("timeout", "OpenCode Go login cancelled");
    }
    if (method !== "apiKey") {
      throw new BridgeError("invalidRequest", "OpenCode Go supports only apiKey login");
    }
    events.onEvent({ type: "openUrl", url: AUTH_URL });
    // OMP onAuth instructions ("Log in and copy your API key") plus the exact
    // onPrompt message ("Paste your OpenCode Zen API key"). OMP performs no
    // key validation for this provider, so none is faked here either.
    events.onEvent({ type: "pasteHint", detail: "Log in and copy your API key, then paste your OpenCode Zen API key" });
    if (signal.aborted) {
      throw new BridgeError("timeout", "OpenCode Go login cancelled");
    }
    const secret = inputs.apiKey?.trim() ?? "";
    if (secret === "") {
      throw new BridgeError("invalidRequest", "OpenCode Go API key is required");
    }
    return { credential: { kind: "apiKey", secret } };
  },
};

export const providerDefinition: ProviderDefinition = {
  id: "opencode-go",
  displayName: "OpenCode Go",
  supportTier: "bestEffort",
  connectorTransport: "builtin-opencode-go",
  authMethods: ["apiKey"],
  credentialKinds: ["apiKey"],
  productKind: "quota",
  sourceKind: "firstPartyApi",
  authorizationBasis: "apiKey",
  declaredUnit: "percent",
  declaredWindows: ["5h","7d","monthly"],
  pollingPolicy: "notPolled",
  loginFields: [],
  ompDerived: true,
};
