/**
 * What we use of the unchanged upstream copies under bridge/upstream/copies.
 * package.json sends the type checker here for every "#upstream/*" import and
 * the runtime to the copy itself: the copies do not pass our stricter compiler
 * settings and must not be edited. test/upstream-connector.test.ts loads every
 * reader named here.
 */
export type UpstreamAmount = {
  readonly used?: number;
  readonly limit?: number;
  readonly remaining?: number;
  readonly usedFraction?: number;
  readonly remainingFraction?: number;
  readonly unit: "percent" | "tokens" | "requests" | "credits" | "usd" | "kwh" | "minutes" | "bytes" | "unknown";
};

export type UpstreamLimit = {
  readonly id: string;
  readonly label: string;
  readonly window?: {
    readonly id?: string;
    readonly label?: string;
    readonly durationMs?: number;
    readonly resetsAt?: number;
    /** Set when resetsAt is only a step of regeneration, not a full reset. */
    readonly resetLabel?: string;
  };
  readonly amount: UpstreamAmount;
};

/** Without refreshToken, which a reader must not get: only our own code renews a login. */
export type UpstreamCredential = {
  readonly type: "api_key" | "oauth";
  readonly apiKey?: string;
  readonly accessToken?: string;
  readonly expiresAt?: number;
  readonly accountId?: string;
  readonly email?: string;
  readonly orgId?: string;
  readonly enterpriseUrl?: string;
  readonly apiEndpoint?: string;
};

export type UpstreamReader = {
  readonly id: string;
  fetchUsage(
    params: {
      readonly provider: string;
      readonly credential: UpstreamCredential;
      readonly baseUrl?: string;
      readonly signal: AbortSignal;
    },
    context: {
      readonly fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
      readonly retryWait: () => Promise<void>;
    },
  ): Promise<{ readonly limits: readonly UpstreamLimit[] } | null>;
};

/** From usage.ts. */
export function resolveUsedFraction(limit: UpstreamLimit): number | undefined;

/** From usage/<file>.ts, one reader per file. */
export const alibabaTokenPlanUsageProvider: UpstreamReader;
export const claudeUsageProvider: UpstreamReader;
/** The limits of a plain usage answer; null when it has none. */
export function parseClaudeUsagePayload(answer: unknown): object | null;
export const cursorUsageProvider: UpstreamReader;
export const githubCopilotUsageProvider: UpstreamReader;
export const kimiUsageProvider: UpstreamReader;
export const minimaxCodeUsageProvider: UpstreamReader;
export const openaiCodexUsageProvider: UpstreamReader;
export const opencodeGoUsageProvider: UpstreamReader;
export const syntheticUsageProvider: UpstreamReader;
export const umansUsageProvider: UpstreamReader;
export const xaiOauthUsageProvider: UpstreamReader;
export const zaiUsageProvider: UpstreamReader;
