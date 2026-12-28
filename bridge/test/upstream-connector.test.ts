import { describe, expect, test } from "bun:test";
import { syntheticUsageProvider } from "#upstream/usage/synthetic";
import { xaiOauthUsageProvider } from "#upstream/usage/xai-oauth";
import type { UpstreamAmount, UpstreamLimit, UpstreamReader } from "#upstream/usage";
import { fetchUpstreamUsage } from "../src/connectors/upstream";
import { BridgeError } from "../src/protocol";
import type { BridgeCredential } from "../src/protocol";
import type { Fetcher } from "../src/dispatch";
import { buildUsageRequest } from "./helpers";

const NOW_MS = 1787011200500;
const KEY = "invented-key";
const ANSWER = { planWeeklyLimit: { nextRegenAt: "2026-07-10T08:17:04.000Z", percentRemaining: 7.615, nextRegenPercent: 2 } };

function read(options: {
  fetcher?: Fetcher;
  reader?: UpstreamReader;
  credential?: BridgeCredential;
  providerId?: string;
  deadlineAtMs?: number;
  carriesLimits?: (url: string) => boolean;
} = {}) {
  const providerId = options.providerId ?? "synthetic";
  return fetchUpstreamUsage({
    reader: options.reader ?? syntheticUsageProvider,
    request: buildUsageRequest({
      providerId,
      connectorId: providerId,
      credential: options.credential ?? { kind: "apiKey", secret: KEY },
      deadlineAtMs: options.deadlineAtMs ?? NOW_MS + 30_000,
    }),
    fetcher: options.fetcher ?? (async () => Response.json(ANSWER)),
    nowMs: NOW_MS,
    connectorVersion: "synthetic-2",
    sourceKind: "firstPartyApi",
    endpointLabel: "Synthetic quotas",
    ...(options.carriesLimits === undefined ? {} : { carriesLimits: options.carriesLimits }),
  });
}

async function failure(run: Promise<unknown>): Promise<BridgeError> {
  const error = await run.then(() => undefined, (caught: unknown) => caught);
  if (!(error instanceof BridgeError)) throw new Error(`expected a BridgeError, got ${String(error)}`);
  return error;
}

function readerOf(limits: readonly UpstreamLimit[]): UpstreamReader {
  return { id: "synthetic", fetchUsage: async () => ({ limits }) };
}

async function row(amount: UpstreamAmount, window?: UpstreamLimit["window"]) {
  const response = await read({ reader: readerOf([{ id: "row", label: "Row", amount, ...(window ? { window } : {}) }]) });
  return response.report.windows[0];
}

describe("upstream connection: the unchanged reader", () => {
  test("reads the upstream example answer into our report", async () => {
    const calls: { url: string; authorization: string | null }[] = [];
    const response = await read({
      fetcher: async (url, init) => {
        calls.push({ url, authorization: new Headers(init.headers).get("authorization") });
        return Response.json(ANSWER);
      },
    });
    expect(calls).toEqual([{ url: "https://api.synthetic.new/v2/quotas", authorization: `Bearer ${KEY}` }]);
    expect(response.report).toMatchObject({ connectorVersion: "synthetic-2", fetchedAtMs: NOW_MS, sourceKind: "firstPartyApi" });
    expect(response.report.windows).toHaveLength(1);
    const [weekly] = response.report.windows;
    expect(weekly).toMatchObject({ id: "synthetic:usd:7d", label: "Synthetic Credits", unit: "percent", severity: "warning" });
    expect(weekly?.resolvedFraction).toBeCloseTo(0.92385, 9);
    expect(weekly?.resetsAtMs, "a regeneration step is not a reset").toBeUndefined();
  });

  test("every reader named in the types exists under its provider id", async () => {
    const readers = [
      ["alibaba-token-plan", "alibabaTokenPlanUsageProvider", "alibaba-token-plan"],
      ["claude", "claudeUsageProvider", "anthropic"],
      ["cursor", "cursorUsageProvider", "cursor"],
      ["github-copilot", "githubCopilotUsageProvider", "github-copilot"],
      ["kimi", "kimiUsageProvider", "kimi-code"],
      ["minimax-code", "minimaxCodeUsageProvider", "minimax-code"],
      ["openai-codex", "openaiCodexUsageProvider", "openai-codex"],
      ["opencode-go", "opencodeGoUsageProvider", "opencode-go"],
      ["synthetic", "syntheticUsageProvider", "synthetic"],
      ["umans", "umansUsageProvider", "umans"],
      ["xai-oauth", "xaiOauthUsageProvider", "xai-oauth"],
      ["zai", "zaiUsageProvider", "zai"],
    ] as const;
    for (const [file, name, providerId] of readers) {
      const module: Record<string, UpstreamReader> = await import(`#upstream/usage/${file}`);
      expect(module[name]?.id, file).toBe(providerId);
      expect(module[name]?.fetchUsage, file).toBeFunction();
    }
  });
});

describe("upstream connection: why there is no report", () => {
  test.each([
    [401, "authRequired"],
    [403, "permissionDenied"],
    [429, "rateLimited"],
    [500, "upstreamError"],
  ] as const)("HTTP %d is reported as %s", async (status, kind) => {
    const error = await failure(read({
      fetcher: async () => new Response("no", { status, headers: { "retry-after": "120" } }),
    }));
    expect(error.kind).toBe(kind);
    expect(error.retryAfterMs).toBe(status === 429 ? 120_000 : undefined);
  });

  test("a network failure is transport and never shows the key", async () => {
    const error = await failure(read({ fetcher: async () => { throw new Error(`refused for ${KEY}`); } }));
    expect(error.kind).toBe("transport");
    expect(error.message).not.toContain(KEY);
  });

  test("a server that never answers ends at the deadline", async () => {
    const error = await failure(read({
      deadlineAtMs: NOW_MS + 20,
      fetcher: (_url, init) => new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      }),
    }));
    expect(error.kind).toBe("timeout");
  });

  test("an answer the reader cannot use is malformed", async () => {
    expect((await failure(read({ fetcher: async () => Response.json({}) }))).kind).toBe("malformedPayload");
    expect((await failure(read({ fetcher: async () => new Response("<html>") }))).kind).toBe("malformedPayload");
  });

  test("the text of an error the reader throws is not passed on", async () => {
    const error = await failure(read({
      reader: {
        id: "synthetic",
        fetchUsage: async (_params, { fetch }) => {
          const response = await fetch("https://example.com/usage?team=1");
          throw new Error(await response.text());
        },
      },
      fetcher: async () => new Response("private server text", { status: 401 }),
    }));
    expect(error.kind).toBe("authRequired");
    expect(error.message).not.toContain("private server text");
  });

  test("a login the reader does not accept asks for a new one, without a request", async () => {
    let calls = 0;
    const error = await failure(read({
      credential: { kind: "oauth", secret: "invented", oauth: { access: "invented" } },
      fetcher: async () => { calls += 1; return Response.json(ANSWER); },
    }));
    expect(error.kind).toBe("authRequired");
    expect(calls).toBe(0);
  });

  test("a missing login and a foreign provider are refused", async () => {
    expect((await failure(read({ credential: { kind: "none" } }))).kind).toBe("missingCredential");
    expect((await failure(read({ providerId: "zai" }))).kind).toBe("invalidProvider");
  });

  test("no limits is noData, but a refused call is named first", async () => {
    expect((await failure(read({ reader: readerOf([]) }))).kind).toBe("noData");
    const refused: UpstreamReader = {
      id: "synthetic",
      fetchUsage: async (_params, { fetch }) => { await fetch("https://example.com/usage"); return { limits: [] }; },
    };
    const error = await failure(read({ reader: refused, fetcher: async () => new Response("", { status: 403 }) }));
    expect(error.kind).toBe("permissionDenied");
  });

  test("a failure that a repeated call repaired does not hide an unreadable answer", async () => {
    let calls = 0;
    const retrying: UpstreamReader = {
      id: "synthetic",
      fetchUsage: async (_params, { fetch }) => {
        await fetch("https://example.com/usage");
        await fetch("https://example.com/usage");
        return null;
      },
    };
    const error = await failure(read({
      reader: retrying,
      fetcher: async () => new Response("{}", { status: (calls += 1) === 1 ? 503 : 200 }),
    }));
    expect(error.kind).toBe("malformedPayload");
  });
});

describe("upstream connection: one of several calls fails", () => {
  const BILLING = "https://cli-chat-proxy.grok.com/v1/billing";
  const day = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
  const token = ["{}", JSON.stringify({ sub: "invented" }), "sig"].map((part) => Buffer.from(part).toString("base64url")).join(".");
  const answers: Record<string, unknown> = {
    "https://auth.x.ai/oauth2/userinfo": { sub: "invented", email: "user@example.com" },
    [`${BILLING}?format=credits`]: { config: {
      isUnifiedBillingUser: true,
      creditUsagePercent: 18,
      currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", start: day(-5), end: day(2) },
    } },
    [BILLING]: { config: {
      monthlyLimit: { val: 1000 }, used: { val: 250 }, billingPeriodStart: day(-10), billingPeriodEnd: day(20),
    } },
  };
  const readXai = (failing?: string, bad: () => Response = () => new Response("", { status: 503 })) => read({
    providerId: "xai-oauth",
    reader: xaiOauthUsageProvider,
    credential: { kind: "oauth", secret: token, oauth: { access: token } },
    carriesLimits: (url) => url.startsWith(BILLING),
    fetcher: async (url) => url === failing ? bad() : Response.json(answers[url]),
  });
  const ids = async (run: ReturnType<typeof readXai>) => (await run).report.windows.map((window) => window.id);
  // No amount at all: UsageResponseDecoder counts such a row in skippedLimits.
  const unread = { id: "unread:1", unit: "unknown", severity: "unknown" } as const;

  test("a lost limit is reported as one that could not be read", async () => {
    expect(await ids(readXai())).toEqual(["xai-oauth:credits:1w", "xai-oauth:included:1mo"]);
    expect(await ids(readXai(BILLING))).toEqual(["xai-oauth:credits:1w", "unread:1"]);
    expect(await ids(readXai(`${BILLING}?format=credits`))).toEqual(["xai-oauth:included:1mo", "unread:1"]);
    expect((await readXai(BILLING)).report.windows.at(-1)).toEqual(unread);
  });

  test("an unreadable answer loses its limits too", async () => {
    expect(await ids(readXai(BILLING, () => new Response("<html>")))).toEqual(["xai-oauth:credits:1w", "unread:1"]);
  });

  test("a failed call without limits stays silent", async () => {
    expect(await ids(readXai("https://auth.x.ai/oauth2/userinfo"))).toEqual(["xai-oauth:credits:1w", "xai-oauth:included:1mo"]);
  });

  test("an address that answered on a second try does not count", async () => {
    let calls = 0;
    const response = await read({
      reader: {
        id: "synthetic",
        fetchUsage: async (_params, { fetch }) => {
          await fetch("https://example.com/usage");
          await fetch("https://example.com/usage");
          return { limits: [{ id: "row", label: "Row", amount: { usedFraction: 0.5, unit: "percent" } }] };
        },
      },
      fetcher: async () => new Response("{}", { status: (calls += 1) === 1 ? 503 : 200 }),
    });
    expect(response.report.windows.map((window) => window.id)).toEqual(["row"]);
  });

  test("without any limit the reason comes from the call that carries limits", async () => {
    const error = await failure(read({
      carriesLimits: (url) => url.endsWith("/usage"),
      reader: {
        id: "synthetic",
        fetchUsage: async (_params, { fetch }) => {
          await fetch("https://example.com/usage");
          await fetch("https://example.com/name");
          return null;
        },
      },
      fetcher: async (url) => new Response("", { status: url.endsWith("/usage") ? 429 : 403 }),
    }));
    expect(error.kind).toBe("rateLimited");
  });
});

describe("upstream connection: login and rows", () => {
  test("the refresh token is never given to a reader", async () => {
    let seen: unknown;
    await read({
      credential: { kind: "oauth", secret: "access", oauth: { access: "access", refresh: "refresh", expiresAtMs: 5 } },
      reader: {
        id: "synthetic",
        fetchUsage: async ({ credential }) => {
          seen = credential;
          return { limits: [{ id: "row", label: "Row", amount: { usedFraction: 0.5, unit: "percent" } }] };
        },
      },
    });
    expect(seen).toEqual({ type: "oauth", accessToken: "access", expiresAt: 5 });
  });

  test("amounts that agree are kept, with the reset time", async () => {
    expect(await row({ used: 30, limit: 40, remaining: 10, usedFraction: 0.75, unit: "requests" }, { resetsAt: 1787011300000.4 }))
      .toEqual({
        id: "row", label: "Row", unit: "requests", severity: "ok",
        resolvedFraction: 0.75, used: 30, limit: 40, remaining: 10, resetsAtMs: 1787011300000,
      });
  });

  test("use above the limit stays visible although upstream caps the fraction", async () => {
    expect(await row({ used: 60, limit: 40, remaining: 0, usedFraction: 1, unit: "requests" }))
      .toMatchObject({ resolvedFraction: 1.5, severity: "exhausted", used: 60, limit: 40, remaining: 0 });
  });

  test("a rounded amount that contradicts the fraction is left out", async () => {
    const window = await row({ used: 22, limit: 24, remaining: 2, usedFraction: 0.92385, unit: "usd" });
    expect(window).toEqual({
      id: "row", label: "Row", unit: "usd", severity: "warning", resolvedFraction: 0.92385, limit: 24,
    });
  });

  test("a row without a known share stays, and an unknown unit is named so", async () => {
    expect(await row({ remaining: 12, unit: "kwh" }))
      .toEqual({ id: "row", label: "Row", unit: "unknown", severity: "unknown", remaining: 12 });
  });
});
