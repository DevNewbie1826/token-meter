/**
 * Small shared shim for the unchanged upstream usage readers under
 * `bridge/upstream/copies`.
 *
 * Every file in `copies/` is a byte-for-byte copy of the pinned oh-my-pi
 * release (except the three symlinks that point here for `../utils`, `../error` and
 * `../error/classes`). Imports of `@oh-my-pi/*` resolve here through the
 * `paths` entry in `bridge/tsconfig.json`; the symlinks make the relative
 * `../utils` / `../error` imports land on this same file.
 *
 * Only the small shared helpers the copied readers actually import live here.
 * The upstream version comes from `pin.json` (single place, G1); data-backed
 * catalog lookups carry the exact rules the readers use.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import pin from "./pin.json" with { type: "json" };

// ─── version / agent dirs ──────────────────────────────────────────────────

/** Upstream version from the one pin file. */
export const USER_AGENT = `omp/${pin.version}`;

function configRoot(): string {
  return path.join(os.homedir(), process.env["PI_CONFIG_DIR"] || ".omp");
}

/** Upstream agent directory (~/.omp/agent), honoring the explicit override. */
export function getAgentDir(): string {
  const override = process.env["PI_CODING_AGENT_DIR"]?.trim();
  if (override) return path.resolve(override);
  return path.join(configRoot(), "agent");
}

let cachedInstallId: string | undefined;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Upstream install id: a persisted UUID under the config root, best effort. */
export function getInstallId(): string {
  if (cachedInstallId) return cachedInstallId;
  const filePath = path.join(configRoot(), "install-id");
  try {
    const existing = fs.readFileSync(filePath, "utf8").trim();
    if (UUID_RE.test(existing)) {
      cachedInstallId = existing;
      return existing;
    }
  } catch {
    // missing/unreadable: generate below
  }
  const next = crypto.randomUUID();
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, `${next}\n`, { mode: 0o600 });
  } catch {
    // ephemeral id
  }
  cachedInstallId = next;
  return next;
}

// ─── environment / generic helpers ─────────────────────────────────────────

/** Upstream `$env` is Bun.env. */
export const $env: Record<string, string> = Bun.env as Record<string, string>;

/** Call `fn` once and reuse its value (upstream abortable.ts). */
export function once<T>(fn: () => T): () => T {
  let store: { value: T } | undefined;
  return () => {
    if (store) return store.value;
    const value = fn();
    store = { value };
    return value;
  };
}

/** Lowercase ASCII slug (upstream slugify.ts). */
export function slugify(input: string, options?: { maxLength?: number }): string {
  if (options?.maxLength !== undefined && !(Number.isInteger(options.maxLength) && options.maxLength >= 0)) {
    throw new RangeError(`slugify maxLength must be a non-negative integer, got ${options.maxLength}`);
  }
  const slug = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return options?.maxLength === undefined ? slug : slug.slice(0, options.maxLength).replace(/-+$/g, "");
}

// ─── type guards / numbers ─────────────────────────────────────────────────

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function toNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

export function toBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

export function isAnthropicOAuthToken(key: string): boolean {
  return key.includes("sk-ant-oat");
}

// ─── headers / retry hints ─────────────────────────────────────────────────

type OperatingSystem = "windows" | "macos" | "linux";
const CHROME_RELEASE_MS = 28 * 86_400_000;
const CHROME_RELEASE_0_MS = Date.UTC(2024, 10, 12);
const CHROME_MAJOR_0 = 131;

/** Desktop Chrome user agent matching upstream headers.ts. */
export function chromeUserAgent(operatingSystem: OperatingSystem, version?: number): string {
  const major =
    version ?? CHROME_MAJOR_0 + Math.max(0, Math.floor((Date.now() - CHROME_RELEASE_0_MS) / CHROME_RELEASE_MS));
  const platform =
    operatingSystem === "windows"
      ? "Windows NT 10.0; Win64; x64"
      : operatingSystem === "macos"
        ? "Macintosh; Intel Mac OS X 10_15_7"
        : "X11; Linux x86_64";
  return `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

/** Header retry hints from upstream pi-utils/fetch-retry (the readers call it with a Response). */
export function extractRetryHint(source: Response | Headers | null | undefined): number | undefined {
  const headers = source instanceof Headers ? source : source?.headers;
  if (!headers) return undefined;
  const retryAfterMs = headers.get("retry-after-ms");
  if (retryAfterMs) {
    const ms = Number(retryAfterMs);
    if (Number.isFinite(ms) && ms >= 0) return ms;
  }
  const retryAfter = headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
    const parsedDate = Date.parse(retryAfter);
    if (!Number.isNaN(parsedDate)) return Math.max(0, parsedDate - Date.now());
  }
  const rateLimitResetMs = headers.get("x-ratelimit-reset-ms");
  if (rateLimitResetMs) {
    const value = Number(rateLimitResetMs);
    if (Number.isFinite(value) && value > 0) {
      const targetMs = value > 1e12 ? value : value > 1e9 ? value * 1000 : undefined;
      if (targetMs === undefined) return value;
      const delta = targetMs - Date.now();
      if (delta > 0) return delta;
    }
  }
  const rateLimitReset = headers.get("x-ratelimit-reset");
  if (rateLimitReset) {
    const resetSeconds = Number.parseInt(rateLimitReset, 10);
    if (!Number.isNaN(resetSeconds)) {
      const delta = resetSeconds * 1000 - Date.now();
      if (delta > 0) return delta;
    }
  }
  const rateLimitResetAfter = headers.get("x-ratelimit-reset-after");
  if (rateLimitResetAfter) {
    const seconds = Number(rateLimitResetAfter);
    if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000;
  }
  return undefined;
}

// ─── errors ────────────────────────────────────────────────────────────────

export class ProviderHttpError extends Error {
  readonly status: number;
  readonly headers: Headers | undefined;
  readonly code: string | undefined;

  constructor(
    message: string,
    status: number,
    options?: { cause?: unknown; headers?: Headers; code?: string },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "ProviderHttpError";
    this.status = status;
    this.headers = options?.headers;
    this.code = options?.code;
  }
}

export class OAuthError extends Error {
  readonly kind: string;
  readonly provider: string | undefined;
  readonly status: number | undefined;
  readonly code: string | undefined;
  readonly definitive: boolean | undefined;

  constructor(
    message: string,
    options: {
      cause?: unknown;
      kind?: string;
      provider?: string;
      status?: number;
      code?: string;
      definitive?: boolean;
    } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "OAuthError";
    this.kind = options.kind ?? "http";
    this.provider = options.provider;
    this.status = options.status;
    this.code = options.code;
    this.definitive = options.definitive;
  }
}

export function isTransientStatus(status: number | undefined): boolean {
  return status !== undefined && (status === 408 || status === 429 || status >= 500);
}

// ─── omptype runtime schema stub ───────────────────────────────────────────

export interface Schema {
  array(): Schema;
}

const schema: Schema = { array: () => schema };

/** Upstream usage.ts only builds schemas at module load; readers never validate with them. */
export function type(_definition: unknown): Schema {
  return schema;
}

// ─── catalog lookups (rules used by the copied readers) ────────────────────

const PROVIDER_BASE_URLS: Readonly<Record<string, { baseUrl?: string; baseUrlEnv?: string }>> = {
  "kimi-code": { baseUrl: "https://api.kimi.com/coding/v1", baseUrlEnv: "KIMI_CODE_BASE_URL" },
  "kimi-code-global": { baseUrl: "https://api.kimi.ai/coding/v1" },
};

export function providerBaseUrl(provider: string): string | undefined {
  return PROVIDER_BASE_URLS[provider]?.baseUrl;
}

export function providerBaseUrlEnv(provider: string): string | undefined {
  return PROVIDER_BASE_URLS[provider]?.baseUrlEnv;
}

type QuotaTierRule = {
  defaultTier?: string;
  tiers: readonly { label: string; models: readonly string[] }[];
  fallbacks: readonly { label: string; substring: string }[];
};

const QUOTA_TIERS: Readonly<Record<string, QuotaTierRule>> = {
  cursor: {
    defaultTier: "api",
    tiers: [{ label: "auto", models: ["composer-2.5", "default"] }],
    fallbacks: [
      { label: "auto", substring: "grok" },
      { label: "auto", substring: "composer" },
    ],
  },
  "openai-codex": {
    tiers: [
      { label: "spark", models: ["gpt-5.3-codex-spark"] },
      { label: "chat", models: ["gpt-5.3-codex"] },
    ],
    fallbacks: [
      { label: "spark", substring: "-spark" },
      { label: "chat", substring: "gpt-" },
    ],
  },
};

export function quotaTierFor(provider: string, model: string): string | undefined {
  const rule = QUOTA_TIERS[provider];
  if (!rule) return undefined;
  for (const tier of rule.tiers) {
    if (tier.models.includes(model)) return tier.label;
  }
  for (const fallback of rule.fallbacks) {
    if (model.includes(fallback.substring)) return fallback.label;
  }
  return rule.defaultTier;
}

function globMatch(pattern: string, value: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(value);
}

type PlanRequirement = {
  tiers: readonly {
    tier: string;
    match: { exact?: readonly string[]; glob?: readonly string[]; substring?: readonly string[] };
  }[];
};

const PLAN_REQUIREMENTS: Readonly<Record<string, PlanRequirement>> = {
  "openai-codex": {
    tiers: [
      { tier: "pro", match: { substring: ["-spark"] } },
      {
        tier: "paid",
        match: {
          exact: ["gpt-5.6", "gpt-5.6-sol", "gpt-5.6-sol-pro", "gpt-5.6-luna", "gpt-5.6-luna-pro"],
          glob: [
            "*/gpt-5.6",
            "*/gpt-5.6-sol",
            "*/gpt-5.6-sol-pro",
            "*/gpt-5.6-luna",
            "*/gpt-5.6-luna-pro",
            "gpt-6.1-terra*",
            "*/gpt-6.1-terra*",
            "gpt-6.2-astra*",
            "*/gpt-6.2-astra*",
            "gpt-6.2-sol*",
            "*/gpt-6.2-sol*",
            "gpt-6.3-astra*",
            "*/gpt-6.3-astra*",
          ],
        },
      },
    ],
  },
};

export function planRequirementFor(provider: string, model: string): string | undefined {
  const rule = PLAN_REQUIREMENTS[provider];
  if (!rule) return undefined;
  const lower = model.toLowerCase();
  for (const tier of rule.tiers) {
    if (tier.match.exact?.includes(model)) return tier.tier;
    if (tier.match.substring?.some(part => model.includes(part))) return tier.tier;
    if (tier.match.glob?.some(pattern => globMatch(pattern, lower))) return tier.tier;
  }
  return undefined;
}

const ANTHROPIC_FAMILIES = ["opus", "sonnet", "haiku", "fable", "mythos"] as const;

export function classifyModel(
  provider: string,
  modelId: string,
): { class: string; family?: string } {
  const lower = modelId.toLowerCase();
  if (provider === "anthropic" || lower.includes("claude")) {
    const family = ANTHROPIC_FAMILIES.find(name => lower.includes(name));
    return family ? { class: "anthropic", family } : { class: "anthropic" };
  }
  return { class: "unknown" };
}

const ORG_SCOPED_AUTH_PROVIDERS = new Set(["anthropic", "openai-codex"]);

export function authPolicyFor(provider: string): { orgScopedIdentity?: boolean } | undefined {
  if (!ORG_SCOPED_AUTH_PROVIDERS.has(provider)) return undefined;
  return { orgScopedIdentity: true };
}

// ─── catalog wire helpers ──────────────────────────────────────────────────

export const CODEX_BASE_URL = "https://chatgpt.com/backend-api";
export const CURSOR_DEFAULT_BASE_URL = "https://api2.cursor.sh";
export const COPILOT_GITHUB_HEADERS = {
  "User-Agent": "copilot/1.0.82",
} as const;

export function readCopilotTokenBilling(data: unknown): boolean | undefined {
  if (!isRecord(data)) return undefined;
  const snapshots = isRecord(data.quota_snapshots) ? data.quota_snapshots : undefined;
  const premium = snapshots && isRecord(snapshots.premium_interactions) ? snapshots.premium_interactions : undefined;
  const flags = [data.token_based_billing, premium?.token_based_billing];
  if (flags.includes(true)) return true;
  return flags.includes(false) ? false : undefined;
}

export const ALIBABA_TOKEN_PLAN_CN_BASE_URL =
  "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1";

const ALIBABA_TOKEN_PATTERN = /^sk-[A-Za-z0-9._~+/-]+={0,2}$/;

export interface AlibabaTokenPlanCredential {
  token: string;
  cookie?: string;
  baseUrl?: string;
}

export function parseAlibabaTokenPlanCredential(value: string): AlibabaTokenPlanCredential | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!trimmed.startsWith("{")) return ALIBABA_TOKEN_PATTERN.test(trimmed) ? { token: trimmed } : null;
  try {
    const parsed = JSON.parse(trimmed) as { token?: unknown; cookie?: unknown; baseUrl?: unknown };
    if (typeof parsed.token !== "string" || !ALIBABA_TOKEN_PATTERN.test(parsed.token.trim())) return null;
    if (parsed.cookie !== undefined && typeof parsed.cookie !== "string") return null;
    if (parsed.baseUrl !== undefined && typeof parsed.baseUrl !== "string") return null;
    const token = parsed.token.trim();
    const cookie = parsed.cookie?.trim();
    const baseUrl = parsed.baseUrl?.trim();
    const credential: AlibabaTokenPlanCredential = { token };
    if (cookie) credential.cookie = cookie;
    if (baseUrl) credential.baseUrl = baseUrl;
    return credential;
  } catch {
    return null;
  }
}
