/**
 * What a person sees today must stay visible when a provider changes its
 * reader. today/<provider>.json holds answers from the tests of our first
 * readers, recorded with the rows or the error these readers made of them.
 *
 * Names and order may change. A share, an amount, a reset, "nothing to show"
 * and the kind of an error may not, unless the case names the reason in
 * "changed". That reason is then the only thing checked.
 */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lookupConnector } from "../src/dispatch";
import "../src/providers";
import { BridgeError } from "../src/protocol";
import type { BridgeCredential, BridgeErrorKind, UsageWindow } from "../src/protocol";
import { buildUsageRequest } from "./helpers";

type Case = {
  readonly nowMs: number;
  readonly credential: BridgeCredential;
  readonly answers: readonly { readonly call: string; readonly status: number; readonly retryAfter?: string; readonly body: string }[];
  readonly today: { readonly rows?: readonly UsageWindow[]; readonly error?: BridgeErrorKind; readonly retryAfterMs?: number };
  readonly changed?: string;
};

/** The rows the app accepts, see UsageResponseDecoder.swift. */
function shown(rows: readonly UsageWindow[]): readonly UsageWindow[] {
  return rows.filter(({ resolvedFraction, used, limit, remaining }) => {
    const amounts = [resolvedFraction, used, limit, remaining].filter((amount) => amount !== undefined);
    return amounts.length > 0 && amounts.every((amount) => amount >= 0) && limit !== 0
      && (remaining === undefined || limit === undefined || remaining <= limit);
  });
}

/** The app refuses a report without any good row. */
function refused(rows: readonly UsageWindow[]): "malformedPayload" | undefined {
  return shown(rows).length === 0 ? "malformedPayload" : undefined;
}

function near(a: number | undefined, b: number | undefined, slack: number): boolean {
  return a === b || (a !== undefined && b !== undefined && Math.abs(a - b) <= slack);
}

function same(today: UsageWindow, now: UsageWindow): boolean {
  if (!near(today.resetsAtMs, now.resetsAtMs, 1)) return false;
  if (today.resolvedFraction !== undefined) return near(today.resolvedFraction, now.resolvedFraction, 1e-9);
  return (["used", "limit", "remaining"] as const).every((name) => today[name] === undefined || near(today[name], now[name], 1e-9));
}

/** Each address gives its answers in the recorded order, the last one again and again. */
function replay(answers: Case["answers"]) {
  const left = new Map<string, Case["answers"][number][]>();
  for (const answer of answers) left.set(answer.call, [...(left.get(answer.call) ?? []), answer]);
  return async (url: string, init: RequestInit = {}): Promise<Response> => {
    const queue = left.get(`${init.method ?? "GET"} ${url}`);
    const answer = queue !== undefined && queue.length > 1 ? queue.shift() : queue?.[0];
    if (answer === undefined) return new Response("{}", { status: 404 });
    return new Response(answer.body, {
      status: answer.status,
      headers: answer.retryAfter === undefined ? {} : { "retry-after": answer.retryAfter },
    });
  };
}

afterEach(() => { setSystemTime(); });

for (const file of readdirSync(join(import.meta.dir, "today"))) {
  const providerId = file.replace(/\.json$/, "");
  const cases: readonly Case[] = await Bun.file(join(import.meta.dir, "today", file)).json();
  describe(`${providerId} shows what it shows today`, () => {
    test.each(cases.map((entry, index) => [index, entry] as const))("answer %d", async (_index, entry) => {
      const { nowMs, today } = entry;
      setSystemTime(nowMs);
      const connector = lookupConnector(providerId);
      if (connector === undefined) throw new Error(`no connector for ${providerId}`);
      const input = {
        request: buildUsageRequest({
          providerId, connectorId: providerId, credential: entry.credential,
          requestedAtMs: nowMs - 500, deadlineAtMs: nowMs + 5_000,
        }),
        fetcher: replay(entry.answers),
        nowMs,
        // OpenCode Go keeps a number of the installation in a file.
        installationIdPath: join(tmpdir(), "token-meter-today", "opencode-install-id"),
      };
      const now = await connector.fetchUsage(input).then(
        ({ report }) => ({ rows: shown(report.windows), error: refused(report.windows), retryAfterMs: undefined }),
        (error: unknown) => {
          if (!(error instanceof BridgeError)) throw error;
          return { rows: [], error: error.kind, retryAfterMs: error.retryAfterMs };
        },
      );
      if (entry.changed !== undefined) return;
      expect(now.error).toBe(today.error ?? refused(today.rows ?? []));
      if (today.retryAfterMs !== undefined) expect(now.retryAfterMs).toBe(today.retryAfterMs);
      const left = [...now.rows];
      for (const row of shown(today.rows ?? [])) {
        const index = left.findIndex((candidate) => same(row, candidate));
        expect(index, `missing: ${JSON.stringify(row)} in ${JSON.stringify(now.rows)}`).toBeGreaterThanOrEqual(0);
        left.splice(index, 1);
      }
    });
  });
}
