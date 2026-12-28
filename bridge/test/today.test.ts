/**
 * What the helper hands to the app must stay what it was when a provider
 * changes its reader. today/<provider>.json holds answers from the tests of
 * our first readers, each with the exact report or error that was made of it.
 *
 * Everything is compared for equality, there is no judging here: a changed
 * number, name, warning, order or waiting time fails. Where a new reader is
 * meant to differ, its rows are written into the file and "why" says what is
 * different for the person.
 */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lookupConnector } from "../src/dispatch";
import "../src/providers";
import { BridgeError } from "../src/protocol";
import type { BridgeCredential, BridgeErrorKind, UsageReport } from "../src/protocol";
import { buildUsageRequest } from "./helpers";

type Case = {
  readonly nowMs: number;
  readonly credential: BridgeCredential;
  readonly answers: readonly { readonly call: string; readonly status: number; readonly retryAfter?: string; readonly body: string }[];
  readonly why?: string;
  readonly gives: { readonly report: UsageReport } | { readonly error: BridgeErrorKind; readonly retryAfterMs: number | null };
};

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
  describe(`${providerId} hands over what is written`, () => {
    test.each(cases.map((entry, index) => [index, entry] as const))("answer %d", async (_index, entry) => {
      const { nowMs, credential, answers, gives } = entry;
      setSystemTime(nowMs);
      const connector = lookupConnector(providerId);
      if (connector === undefined) throw new Error(`no connector for ${providerId}`);
      const input = {
        request: buildUsageRequest({
          providerId, connectorId: providerId, credential,
          requestedAtMs: nowMs - 500, deadlineAtMs: nowMs + 5_000,
        }),
        fetcher: replay(answers),
        nowMs,
        // OpenCode Go keeps a number of the installation in a file.
        installationIdPath: join(tmpdir(), "token-meter-today", "opencode-install-id"),
      };
      const now = await connector.fetchUsage(input).then(
        // As it travels: a share that is no number arrives as null, and the app refuses the row.
        ({ report }): Case["gives"] => ({ report: JSON.parse(JSON.stringify(report)) }),
        (error: unknown): Case["gives"] => {
          if (!(error instanceof BridgeError)) throw error;
          return { error: error.kind, retryAfterMs: error.retryAfterMs ?? null };
        },
      );
      expect(now).toEqual(gives);
    });
  });
}
