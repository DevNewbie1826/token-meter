import { describe, expect, test } from "bun:test";
import { alibabaTokenPlanUsageProvider } from "#upstream/usage/alibaba-token-plan";
import { claudeUsageProvider } from "#upstream/usage/claude";
import { githubCopilotUsageProvider } from "#upstream/usage/github-copilot";
import { minimaxCodeUsageProvider } from "#upstream/usage/minimax-code";
import { openaiCodexUsageProvider } from "#upstream/usage/openai-codex";
import { syntheticUsageProvider } from "#upstream/usage/synthetic";
import { xaiOauthUsageProvider } from "#upstream/usage/xai-oauth";
import type { UpstreamAmount, UpstreamLimit, UpstreamReader } from "#upstream/usage";
import { fetchUpstreamUsage } from "../src/connectors/upstream";
import { MAX_ANSWER_BYTES } from "../src/connectors/provider-http";
import { minimaxCodeConnector } from "../src/providers/minimax-code";
import type { LimitCall } from "../src/connectors/upstream";
import { BridgeError, isRecord } from "../src/protocol";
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
  signal?: AbortSignal;
  limitCall?: (url: string) => LimitCall | undefined;
  baseUrl?: string;
  credentialFields?: { accountId?: string };
} = {}) {
  const providerId = options.providerId ?? "synthetic";
  const defaultLimitCall = (url: string): LimitCall => ({
    limit: url,
    answerFields: ["planWeeklyLimit", "rollingFiveHourLimit", "weeklyTokenLimit"],
  });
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
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.limitCall === undefined ? { limitCall: defaultLimitCall } : { limitCall: options.limitCall }),
    ...(options.credentialFields === undefined ? {} : { credentialFields: options.credentialFields }),
    ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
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

  test("a network failure is named without the text of the error", async () => {
    const error = await failure(read({
      fetcher: async (url) => { throw new TypeError(`refused for ${KEY} at ${url}?team=private`); },
    }));
    expect(error.kind).toBe("transport");
    expect(error.message).toBe("network failure contacting Synthetic quotas");
  });

  test("a refused request does not wait for the rest of its answer", async () => {
    const endless = new Response(new ReadableStream({ start(stream) { stream.enqueue(new TextEncoder().encode("{")); } }), { status: 401 });
    const reader: UpstreamReader = {
      id: "synthetic",
      fetchUsage: async (_params, { fetch }) => {
        await (await fetch("https://example.com/usage")).text();
        return null;
      },
    };
    expect((await failure(read({ reader, fetcher: async () => endless }))).kind).toBe("authRequired");
  }, 1_000);

  test("an answer that breaks off is a network failure", async () => {
    const broken = () => new Response(new ReadableStream({ pull(stream) { stream.error(new TypeError("reset")); } }));
    expect((await failure(read({ fetcher: async () => broken() }))).kind).toBe("transport");
  });

  test("a redirect is not followed, so a login stays on its host", async () => {
    let targetHits = 0;
    const target = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { targetHits += 1; return Response.json({}); } });
    const originHeaders: (string | null)[] = [];
    const origin = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
      originHeaders.push(request.headers.get("authorization"));
      return new Response(null, { status: 302, headers: { location: new URL("/usage", target.url).href } });
    } });
    try {
      const reader: UpstreamReader = {
        id: "synthetic",
        fetchUsage: async (_params, { fetch }) => {
          await fetch(origin.url.href, { headers: { Authorization: `Bearer ${KEY}` } });
          return null;
        },
      };
      const error = await failure(read({ reader, fetcher: fetch }));
      expect(error.kind).toBe("upstreamError");
      expect(error.message).toBe("Synthetic quotas returned HTTP 302");
      expect(originHeaders).toEqual([`Bearer ${KEY}`]);
      expect(targetHits).toBe(0);
    } finally {
      await origin.stop(true);
      await target.stop(true);
      expect(origin.pendingRequests).toBe(0);
      expect(target.pendingRequests).toBe(0);
    }
  });

  test("an answer over the size limit is refused without reading it all", async () => {
    const chunk = new Uint8Array(1024 * 1024).fill(0x20);
    let sent = 0;
    const huge = () => new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= 4 * MAX_ANSWER_BYTES) { controller.close(); return; }
        sent += chunk.byteLength;
        controller.enqueue(chunk);
      },
    }), { status: 200 });
    const reader: UpstreamReader = {
      id: "synthetic",
      fetchUsage: async (_params, { fetch }) => {
        const response = await fetch("https://example.com/usage");
        await response.text();
        return null;
      },
    };
    const error = await failure(read({ reader, fetcher: async () => huge() }));
    expect(error.kind).toBe("malformedPayload");
    expect(error.message).toBe("Synthetic quotas returned an answer that is too large");
    expect(sent).toBeLessThan(2 * MAX_ANSWER_BYTES);
  });

  test("a refused login and a missing plan inside HTTP 200 keep their reason", async () => {
    const minimax = (body: unknown) => failure(read({
      providerId: "minimax-code",
      reader: minimaxCodeUsageProvider,
      limitCall: () => ({
        limit: "quota",
        answerFields: ["base_resp", "model_remains"],
        problem: (answer) => {
          if (!isRecord(answer) || !isRecord(answer["base_resp"])) return undefined;
          if (answer["base_resp"]["status_code"] === 1004) return "authRequired";
          return undefined;
        },
      }),
      fetcher: async () => Response.json(body),
    }));
    const refused = await minimax({ base_resp: { status_code: 1004, status_msg: "private server text" } });
    expect(refused.kind).toBe("authRequired");
    expect(refused.message).not.toContain("private");
    expect((await minimax({ model_remains: [], base_resp: { status_code: 0 } })).kind).toBe("noData");
    expect((await minimax({ model_remains: [{}], base_resp: { status_code: 0 } })).kind).toBe("noData");
  });

  test("a rate limit inside HTTP 200 keeps its waiting time from the headers", async () => {
    const error = await failure(minimaxCodeConnector.fetchUsage({
      request: buildUsageRequest({
        providerId: "minimax-code",
        connectorId: "minimax-code",
        credential: { kind: "apiKey", secret: KEY },
        deadlineAtMs: NOW_MS + 30_000,
      }),
      fetcher: async () => Response.json(
        { base_resp: { status_code: 1002, status_msg: "busy" } },
        { headers: { "retry-after": "7" } },
      ),
      nowMs: NOW_MS,
    }));
    expect(error).toMatchObject({ kind: "rateLimited", retryAfterMs: 7_000 });
  });

  test("a session lookup before the limits counts until they came, also as a web page", async () => {
    const run = (cn: boolean, session: Response, gateway: unknown) => read({
      providerId: "alibaba-token-plan",
      reader: alibabaTokenPlanUsageProvider,
      credential: { kind: "apiKey", secret: JSON.stringify({
        token: "sk-invented",
        cookie: "session_id=invented",
        baseUrl: `https://token-plan.${cn ? "cn-beijing" : "ap-southeast-1"}.maas.aliyuncs.com/compatible-mode/v1`,
      }) },
      limitCall: (url) => {
        const answerFields = ["data", "successResponse", "code"];
        return url.includes("/data/api.json")
          ? { limit: "quota", answerFields, problem: (answer) => isRecord(answer) && answer["code"] === "ConsoleNeedLogin" ? "authRequired" : undefined }
          : { limit: "quota", answerFields };
      },
      fetcher: async (url) => url.includes("/data/api.json") ? Response.json(gateway) : session,
    });
    const json = () => Response.json({ data: { secToken: "invented" } });
    const page = () => new Response('<script>SEC_TOKEN: "invented"</script>');
    const good = { successResponse: true, data: { DataV2: { data: { data: { per5HourPercentage: 0.25 } } } } };
    const login = { code: "ConsoleNeedLogin", successResponse: false };
    for (const [cn, session] of [[false, json], [true, page]] as const) {
      expect((await run(cn, session(), good)).report.windows.map(({ resolvedFraction }) => resolvedFraction)).toEqual([0.25]);
      expect((await failure(run(cn, session(), login))).kind).toBe("authRequired");
      expect((await failure(run(cn, new Response("", { status: 503 }), good))).kind).toBe("upstreamError");
    }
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

  test("a known answer without a limit is noData, and an unknown or non-object answer is malformedPayload", async () => {
    expect((await failure(read({ fetcher: async () => Response.json({}) }))).kind).toBe("malformedPayload");
    expect((await failure(read({ fetcher: async () => Response.json({ unrelated: 1, other: { x: 2 } }) }))).kind).toBe("malformedPayload");
    expect((await failure(read({ fetcher: async () => Response.json({ planWeeklyLimit: {} }) }))).kind).toBe("noData");
    expect((await failure(read({ fetcher: async () => Response.json([]) }))).kind).toBe("malformedPayload");
    expect((await failure(read({ fetcher: async () => new Response("<html>") }))).kind).toBe("malformedPayload");
  });

  test("an answer with only unlisted fields is malformedPayload and keeps its plain JSON values", async () => {
    const foreign = { unrelated: 1, other: { x: 2 }, list: [{ y: "same" }] };
    let seen: unknown;
    const reader: UpstreamReader = {
      id: "synthetic",
      fetchUsage: async (_params, { fetch }) => {
        const response = await fetch("https://example.com/usage");
        const body = await response.text();
        const textAnswer = JSON.parse(body) as Record<string, unknown>;
        const answer = await (await fetch("https://example.com/usage")).json() as Record<string, unknown>;
        const walked: string[] = [];
        for (const key in answer) walked.push(key);
        seen = {
          text: typeof body,
          fromTextKeys: Object.keys(textAnswer),
          keys: Object.keys(answer),
          entries: Object.entries(answer).length,
          spread: Object.keys({ ...answer }),
          json: JSON.stringify(answer),
          inCheck: "unrelated" in answer,
          walked,
        };
        return null;
      },
    };
    const error = await failure(read({
      reader,
      limitCall: () => ({ limit: "usage", answerFields: ["usage", "limit"] }),
      fetcher: async () => Response.json(foreign),
    }));
    expect(error.kind).toBe("malformedPayload");
    expect(seen).toEqual({
      text: "string",
      fromTextKeys: ["unrelated", "other", "list"],
      keys: ["unrelated", "other", "list"],
      entries: 3,
      spread: ["unrelated", "other", "list"],
      json: JSON.stringify(foreign),
      inCheck: true,
      walked: ["unrelated", "other", "list"],
    });
  });

  test("numbers, strings and nested identity reach the reader unchanged, and a listed field gives noData", async () => {
    let seen: unknown;
    const reader: UpstreamReader = {
      id: "synthetic",
      fetchUsage: async (_params, { fetch }) => {
        const body = await (await fetch("https://example.com/usage")).text();
        const parsed = JSON.parse(body) as Record<string, unknown>;
        const nested = parsed["known"] as { x: number; label: string };
        seen = { x: nested.x, label: nested.label, same: parsed["known"] === parsed["known"], count: parsed["count"] };
        return null;
      },
    };
    const error = await failure(read({
      reader,
      limitCall: () => ({ limit: "usage", answerFields: ["known"] }),
      fetcher: async () => Response.json({ known: { x: 2, label: "same" }, count: 1 }),
    }));
    expect(error.kind).toBe("noData");
    expect(seen).toEqual({ x: 2, label: "same", same: true, count: 1 });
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

  test("a failure that a repeated call repaired does not hide an answer without a limit", async () => {
    let calls = 0;
    const retrying: UpstreamReader = {
      id: "synthetic",
      fetchUsage: async (_params, { fetch }) => {
        const first = await fetch("https://example.com/usage");
        if (!first.ok) {
          const second = await fetch("https://example.com/usage");
          const answer = await second.json() as Record<string, unknown>;
          void answer["planWeeklyLimit"];
        }
        return null;
      },
    };
    const error = await failure(read({
      reader: retrying,
      fetcher: async () => new Response(JSON.stringify({ planWeeklyLimit: {} }), { status: (calls += 1) === 1 ? 503 : 200 }),
    }));
    expect(error.kind).toBe("noData");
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
  const billing = (url: string): LimitCall | undefined => url.startsWith(BILLING) ? { limit: url, answerFields: ["config"] } : undefined;
  const readXai = (
    failing?: string,
    bad: () => Response = () => new Response("", { status: 503 }),
    limitCall: typeof billing | null = billing,
  ) => read({
    providerId: "xai-oauth",
    reader: xaiOauthUsageProvider,
    credential: { kind: "oauth", secret: token, oauth: { access: token } },
    ...(limitCall === null ? {} : { limitCall }),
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

  test("an answer the reader leaves out counts, unless the account has no such limit", async () => {
    const shapeless = () => Response.json({ config: { monthlyLimit: { val: 0 } } });
    const naming = (kind: "malformedPayload" | "noData") => (url: string): LimitCall | undefined => billing(url) && {
      limit: url,
      answerFields: ["config"],
      problem: (answer) => isRecord(answer) && isRecord(answer["config"]) && !isRecord(answer["config"]["used"]) && url === BILLING
        ? kind : undefined,
    };
    expect(await ids(readXai(BILLING, shapeless, naming("malformedPayload")))).toEqual(["xai-oauth:credits:1w", "unread:1"]);
    expect(await ids(readXai(BILLING, shapeless, naming("noData")))).toEqual(["xai-oauth:credits:1w"]);
  });

  test("without a description every address counts", async () => {
    expect(await ids(readXai(BILLING, () => new Response("<html>"), null)))
      .toEqual(["xai-oauth:credits:1w", "unread:1"]);
  });

  test("of two addresses for the same limit the last one counts", async () => {
    const usage = { five_hour: { utilization: 20, resets_at: day(1) }, seven_day: { utilization: 75, resets_at: day(3) } };
    const readClaude = (canonical: (signal: AbortSignal | null | undefined) => Promise<Response>, gateway = () => new Response("", { status: 404 })) => read({
      providerId: "anthropic",
      reader: claudeUsageProvider,
      deadlineAtMs: NOW_MS + 200,
      credential: { kind: "oauth", secret: "invented", oauth: { access: "invented" } },
      baseUrl: "https://gateway.example.com/v1",
      limitCall: (url) => url.endsWith("/api/oauth/usage") ? { limit: "usage", answerFields: ["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet", "limits", "extra_usage", "spend"] } : undefined,
      fetcher: async (url, init) => url === "https://api.anthropic.com/api/oauth/usage"
        ? canonical(init.signal) : url.startsWith("https://gateway.") ? gateway() : new Response("", { status: 404 }),
    });
    const good = await readClaude(async () => Response.json(usage));
    expect(good.report.windows.map((window) => window.id)).toEqual(["anthropic:5h", "anthropic:7d"]);
    const silent = (signal: AbortSignal | null | undefined) => new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason));
    });
    for (const gateway of [() => new Response("", { status: 404 }), () => new Response("", { status: 501 }), () => new Response("<html>", { headers: { "content-type": "text/html" } })]) {
      expect((await failure(readClaude(async () => new Response("", { status: 401 }), gateway))).kind).toBe("authRequired");
      expect((await failure(readClaude(silent, gateway))).kind).toBe("timeout");
    }
  });

  test("a waiting time survives the fallback, and a login is refused only by all of them", async () => {
    const readCopilot = (statuses: Record<string, number>, waiting = ["billing", "copilot_internal"]) => read({
      providerId: "github-copilot",
      reader: githubCopilotUsageProvider,
      limitCall: (url) => url.endsWith("/copilot_internal/user")
        ? { limit: "internal", insteadOf: "billing", answerFields: ["copilot_plan", "quota_reset_date", "quota_snapshots"] }
        : { limit: "billing", answerFields: ["login", "timePeriod", "usageItems", "user", "quota_snapshots"] },
      fetcher: async (url) => {
        const [part, status] = Object.entries(statuses).find(([name]) => url.includes(name)) ?? ["", undefined];
        return status === undefined
          ? Response.json({ login: "invented", quota_snapshots: { premium_interactions: { entitlement: 300, remaining: 200, percent_remaining: 66.6, unlimited: false } } })
          : new Response(status === 200 ? JSON.stringify({ quota_snapshots: {} }) : "", {
            status, headers: waiting.includes(part) ? { "retry-after": part === "billing" ? "120" : "121" } : {},
          });
      },
    });
    const copilot = (...args: Parameters<typeof readCopilot>) => failure(readCopilot(...args));
    expect((await readCopilot({ billing: 503 })).report.windows.map((window) => window.id)).toEqual(["copilot:premium"]);
    expect(await copilot({ billing: 429, copilot_internal: 429 }, ["billing"])).toMatchObject({ kind: "rateLimited", retryAfterMs: 120_000 });
    // The longest known wait, and an empty answer does not take it away.
    expect(await copilot({ billing: 429, copilot_internal: 429 })).toMatchObject({ kind: "rateLimited", retryAfterMs: 121_000 });
    expect(await copilot({ billing: 429, copilot_internal: 200 })).toMatchObject({ kind: "rateLimited", retryAfterMs: 120_000 });
    expect(await copilot({ billing: 429, copilot_internal: 401 })).toMatchObject({ kind: "rateLimited", retryAfterMs: 120_000 });
    expect(await copilot({ billing: 401, copilot_internal: 429 })).toMatchObject({ kind: "rateLimited", retryAfterMs: 121_000 });
    expect((await copilot({ billing: 404, copilot_internal: 401 })).kind).toBe("upstreamError");
    expect((await copilot({ billing: 401, copilot_internal: 404 })).kind).toBe("upstreamError");
    expect((await copilot({ billing: 401, copilot_internal: 401 })).kind).toBe("authRequired");
  });

  test("of two failures that count the same the later address names the reason", async () => {
    const copilot = (billing: number, internal: number) => failure(read({
      providerId: "github-copilot",
      reader: githubCopilotUsageProvider,
      limitCall: (url) => url.endsWith("/copilot_internal/user")
        ? { limit: "internal", insteadOf: "billing", answerFields: ["copilot_plan", "quota_reset_date", "quota_snapshots"] }
        : { limit: "billing", answerFields: ["login", "timePeriod", "usageItems", "user", "quota_snapshots"] },
      fetcher: async (url) => url.endsWith("/user") && !url.includes("internal")
        ? Response.json({ login: "invented" }) : new Response("", { status: url.includes("billing") ? billing : internal }),
    }));
    expect((await copilot(403, 401)).kind).toBe("authRequired");
    expect((await copilot(401, 403)).kind).toBe("permissionDenied");
  });

  test("a status that ends the refresh wins over every other failure and over good limits", async () => {
    const asked: string[] = [];
    const xai = (credits: () => Response, monthly: () => Response) => {
      asked.length = 0;
      return failure(read({
        providerId: "xai-oauth",
        reader: xaiOauthUsageProvider,
        credential: { kind: "oauth", secret: token, oauth: { access: token } },
        limitCall: (url) => url.startsWith(BILLING) ? { limit: url, ends: [401, 403, 429], answerFields: ["config"] } : undefined,
        fetcher: async (url) => {
          asked.push(url);
          return url === BILLING ? monthly() : credits();
        },
      }));
    };
    const status = (code: number, wait = "7") => () => new Response("", { status: code, headers: code === 429 ? { "retry-after": wait } : {} });
    const good = () => Response.json(answers[`${BILLING}?format=credits`]);
    for (const credits of [good, status(500), () => new Response("<html>")]) {
      expect((await xai(credits, status(401))).kind).toBe("authRequired");
      expect((await xai(credits, status(403))).kind).toBe("permissionDenied");
      expect(await xai(credits, status(429))).toMatchObject({ kind: "rateLimited", retryAfterMs: 7_000 });
    }
    expect((await xai(status(401), status(500))).kind).toBe("authRequired");
    expect(asked).toEqual([`${BILLING}?format=credits`]);
  });

  test.each([["a", 0], ["b", 1_100]] as const)("the longest wait counts of calls on their way together, %s answers after %i ms", async (slow, afterMs) => {
    const together: UpstreamReader = {
      id: "synthetic",
      fetchUsage: async (_params, { fetch }) => {
        await Promise.all(["a", "b", "c"].map((name) => fetch(`https://example.com/${name}`)));
        await fetch("https://example.com/later");
        return null;
      },
    };
    const asked: string[] = [];
    const error = await failure(read({
      reader: together,
      limitCall: (url) => ({ limit: url, ends: [429], answerFields: ["usage"] }),
      fetcher: async (url) => {
        asked.push(url.slice(-1));
        if (url.endsWith(slow)) await Bun.sleep(afterMs);
        return new Response("", { status: 429, headers: { "retry-after": { a: "10", b: "90", c: "30" }[url.slice(-1)] ?? "" } });
      },
    }));
    expect(error).toMatchObject({ kind: "rateLimited", retryAfterMs: 90_000 });
    expect(asked).toEqual(["a", "b", "c"]);
  });

  test("the main call decides at once, the others only add", async () => {
    const reader: UpstreamReader = {
      id: "synthetic",
      fetchUsage: async (_params, { fetch }) => {
        const answers = await Promise.all(["main", "more", "extra"].map((name) => fetch(`https://example.com/${name}`).catch(() => undefined)));
        return { limits: answers[1]?.ok ? [{ id: "more", label: "More", amount: { unit: "percent", usedFraction: 0.5 } }] : [] };
      },
    };
    const run = (main: () => Response | Promise<Response>, more: (signal: AbortSignal | null | undefined) => Response | Promise<Response>) => read({
      reader,
      limitCall: (url) => url.endsWith("main")
        ? { limit: "main", ends: "always", answerFields: ["usage"] }
        : url.endsWith("more")
          ? { limit: "more", ends: [429], answerFields: ["usage"] }
          : { answerFields: ["usage"] },
      fetcher: async (url, init) => url.endsWith("main") ? main() : url.endsWith("more") ? more(init.signal) : new Response("", { status: 500 }),
    });
    const good = () => Response.json({});
    let stopped = false;
    const never = (signal: AbortSignal | null | undefined) => new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener("abort", () => { stopped = true; reject(signal.reason); });
    });
    // A longer wait that is already known is kept beside a rate limit of the main call.
    const limited = (seconds: string) => new Response("", { status: 429, headers: { "retry-after": seconds } });
    expect(await failure(run(async () => { await Bun.sleep(16); return limited("9"); }, () => limited("90"))))
      .toMatchObject({ kind: "rateLimited", retryAfterMs: 90_000 });
    // The failure of the extra call is not counted.
    expect((await run(good, good)).report.windows.map((window) => window.id)).toEqual(["more"]);
    for (const [status, kind] of [[401, "authRequired"], [500, "upstreamError"], [429, "rateLimited"]] as const) {
      stopped = false;
      expect((await failure(run(() => new Response("", { status }), never))).kind).toBe(kind);
      expect(stopped).toBe(true);
    }
    expect((await failure(run(() => new Response("", { status: 500 }), good))).kind).toBe("upstreamError");
    expect((await failure(run(() => new Response("<html>"), good))).kind).toBe("malformedPayload");
    expect((await failure(run(() => { throw new TypeError("fetch failed"); }, good))).kind).toBe("transport");
    expect(await failure(run(good, () => new Response("", { status: 429, headers: { "retry-after": "9" } }))))
      .toMatchObject({ kind: "rateLimited", retryAfterMs: 9_000 });
  });

  test.each([
    // main, the other call, what is told
    [401, 429, "authRequired"], [403, 429, "permissionDenied"], [429, 500, "rateLimited"], [500, 429, "upstreamError"], [401, 500, "authRequired"],
  ] as const)("main %i beside %i is %s, whichever answers first", async (main, other, kind) => {
    for (const slow of ["main", "other"]) {
      const error = await failure(read({
        reader: {
          id: "synthetic",
          fetchUsage: async (_params, { fetch }) => {
            await Promise.all(["main", "other"].map((name) => fetch(`https://example.com/${name}`)));
            return null;
          },
        },
        limitCall: (url) => url.endsWith("main")
          ? { limit: "main", ends: "always", answerFields: ["usage"] }
          : { limit: "other", ends: [429, 500], answerFields: ["usage"] },
        fetcher: async (url) => {
          if (url.endsWith(slow)) await Bun.sleep(16);
          const status = url.endsWith("main") ? main : other;
          return new Response("", { status, headers: status === 429 ? { "retry-after": "9" } : {} });
        },
      }));
      expect([slow, error.kind, error.retryAfterMs]).toEqual([slow, kind, kind === "rateLimited" ? 9_000 : undefined]);
    }
  });

  test("time that is over is told as such, beside another rate limit and before the first call", async () => {
    const late = (signal: AbortSignal) => failure(read({
      reader: {
        id: "synthetic",
        fetchUsage: async (_params, { fetch }) => {
          await Promise.all(["slow", "limited"].map((name) => fetch(`https://example.com/${name}`).catch(() => undefined)));
          return { limits: [{ id: "row", label: "Row", amount: { unit: "percent", usedFraction: 0.5 } }] };
        },
      },
      signal,
      fetcher: (url, init) => url.endsWith("limited")
        ? Promise.resolve(new Response("", { status: 429 }))
        : new Promise((_resolve, reject) => { init.signal?.addEventListener("abort", () => reject(init.signal?.reason)); }),
    }));
    expect((await late(AbortSignal.timeout(30))).kind).toBe("timeout");
    expect((await late(AbortSignal.abort())).kind).toBe("timeout");
  });

  test("a refresh that runs out of time says so, also beside good limits or an earlier failure", async () => {
    for (const credits of [() => Response.json(answers[`${BILLING}?format=credits`]), () => new Response("", { status: 500 })]) {
      const error = await failure(read({
        providerId: "xai-oauth",
        reader: xaiOauthUsageProvider,
        credential: { kind: "oauth", secret: token, oauth: { access: token } },
        limitCall: billing,
        signal: AbortSignal.timeout(30),
        fetcher: (url, init) => url === BILLING
          ? new Promise((_resolve, reject) => { init.signal?.addEventListener("abort", () => reject(init.signal?.reason)); })
          : Promise.resolve(credits()),
      }));
      expect(error.kind).toBe("timeout");
    }
  });

  test("a reader asks once per refresh, and the failure it saw is the reason", async () => {
    let asked = 0;
    const error = await failure(read({
      providerId: "anthropic",
      reader: claudeUsageProvider,
      credential: { kind: "oauth", secret: "invented", oauth: { access: "invented" } },
      limitCall: (url) => url.endsWith("/api/oauth/usage")
        ? { limit: "usage", answerFields: ["five_hour", "seven_day", "limits"] } : undefined,
      fetcher: async () => {
        asked += 1;
        return new Response("", { status: 503, headers: { "retry-after": "60" } });
      },
    }));
    expect([error.kind, asked]).toEqual(["upstreamError", 1]);
  });

  test("an extra call is not made, and the limits come without it", async () => {
    const asked: string[] = [];
    const usage = { five_hour: { utilization: 20, resets_at: day(1) } };
    const response = await read({
      providerId: "anthropic",
      reader: claudeUsageProvider,
      credential: { kind: "oauth", secret: "invented", oauth: { access: "invented" } },
      limitCall: (url) => url.endsWith("/api/oauth/usage")
        ? { limit: "usage", answerFields: ["five_hour", "seven_day", "limits"] } : undefined,
      fetcher: async (url) => { asked.push(url); return Response.json(usage); },
    });
    expect(asked).toEqual(["https://api.anthropic.com/api/oauth/usage"]);
    expect(response.report.windows.map((window) => window.id)).toEqual(["anthropic:5h"]);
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
      limitCall: (url) => url.endsWith("/usage") ? { limit: "usage", answerFields: ["usage"] } : undefined,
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
    const fields = { accountId: "account", refreshToken: "refresh", accessToken: "other" };
    await read({
      credential: { kind: "oauth", secret: "access", oauth: { access: "access", refresh: "refresh", expiresAtMs: 5 } },
      credentialFields: fields,
      reader: {
        id: "synthetic",
        fetchUsage: async ({ credential }) => {
          seen = credential;
          return { limits: [{ id: "row", label: "Row", amount: { usedFraction: 0.5, unit: "percent" } }] };
        },
      },
    });
    expect(seen).toEqual({ type: "oauth", accessToken: "access", accountId: "account" });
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

  test("an overflow share capped by upstream stays a finite used-up limit", async () => {
    expect(await row({ used: 1e308, limit: 1e-308, usedFraction: 1, unit: "credits" }))
      .toEqual({
        id: "row", label: "Row", unit: "credits", severity: "exhausted",
        resolvedFraction: 1, limit: 1e-308,
      });
  });

  test("an overflow ratio computed from the amounts stays a finite used-up limit", async () => {
    expect(await row({ used: 1e308, limit: 1e-308, remaining: 0, unit: "requests" }))
      .toEqual({
        id: "row", label: "Row", unit: "requests", severity: "exhausted",
        resolvedFraction: 1, limit: 1e-308, remaining: 0,
      });
  });

  test("a rounded amount that contradicts the fraction is left out", async () => {
    const window = await row({ used: 22, limit: 24, remaining: 2, usedFraction: 0.92385, unit: "usd" });
    expect(window).toEqual({
      id: "row", label: "Row", unit: "usd", severity: "warning", resolvedFraction: 0.92385, limit: 24,
    });
  });

  test.each([
    [{ used: -1, limit: 100, usedFraction: 0 }, { used: -1, limit: 100 }],
    [{ used: 42, limit: 0, usedFraction: 0 }, { used: 42, limit: 0 }],
  ] as const)("impossible amounts %j stay in the row, so that the app refuses it", async (amount, amounts) => {
    expect(await row({ ...amount, unit: "requests" }))
      .toEqual({ id: "row", label: "Row", unit: "unknown", severity: "unknown", ...amounts });
  });

  test.each([
    [{ used: -1, limit: 100, remaining: 101, usedFraction: 0 }, { unit: "unknown", severity: "unknown", used: -1, limit: 100 }],
    [{ used: 20, limit: 100, remaining: 101, usedFraction: 0.2 }, { unit: "requests", severity: "ok", resolvedFraction: 0.2, used: 20, limit: 100 }],
    [{ limit: 100, remaining: 150, usedFraction: 0 }, { unit: "requests", severity: "unknown", limit: 100 }],
    [{ limit: 100, remaining: 101 }, { unit: "requests", severity: "unknown", limit: 100 }],
    [{ limit: 100, remaining: -5 }, { unit: "requests", severity: "unknown", limit: 100 }],
    [{ limit: 100, remaining: Number.POSITIVE_INFINITY }, { unit: "requests", severity: "unknown", limit: 100 }],
  ] as const)("leaves an impossible remaining out of %j", async (amount, expected) => {
    expect(await row({ ...amount, unit: "requests" })).toEqual({ id: "row", label: "Row", ...expected });
  });

  test("a limit of 0 does not cost the row its exact share", async () => {
    expect(await row({ used: 5, limit: 0, usedFraction: 1, unit: "credits" }))
      .toEqual({ id: "row", label: "Row", unit: "credits", severity: "exhausted", resolvedFraction: 1, used: 5 });
  });

  test("a row without a known share stays, and an unknown unit is named so", async () => {
    expect(await row({ remaining: 12, unit: "kwh" }))
      .toEqual({ id: "row", label: "Row", unit: "unknown", severity: "unknown", remaining: 12 });
  });
});
