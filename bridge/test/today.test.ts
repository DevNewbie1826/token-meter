/**
 * What a person sees today must stay visible when a provider changes its
 * reader. today/<provider>.json holds answers from the tests of our first
 * readers, recorded with the rows or the error these readers made of them.
 *
 * Both sides are judged as the app does it (UsageResponseDecoder.swift). The
 * names and the order of rows may change, nothing else: a unit, a share, an
 * amount, a reset, a row too many or too few, the number of unreadable rows,
 * the kind of an error. A case with a wanted difference states it exactly in
 * "changed", with the reason; everything else in it is still compared.
 */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lookupConnector } from "../src/dispatch";
import "../src/providers";
import { BridgeError, severityForFraction } from "../src/protocol";
import type { BridgeCredential, BridgeErrorKind, UsageWindow } from "../src/protocol";
import { buildUsageRequest } from "./helpers";

type Row = {
  readonly id: string;
  readonly unit: string;
  readonly share?: number;
  readonly used?: number;
  readonly limit?: number;
  readonly left?: number;
  readonly resetsAtMs?: number;
};
const AMOUNTS = ["share", "used", "limit", "left", "resetsAtMs"] as const;
type Amount = (typeof AMOUNTS)[number];
type Shown = { readonly error?: BridgeErrorKind; readonly rows: readonly Row[]; readonly unreadable: number };

type Case = {
  readonly nowMs: number;
  readonly credential: BridgeCredential;
  readonly answers: readonly { readonly call: string; readonly status: number; readonly retryAfter?: string; readonly body: string }[];
  readonly today: { readonly rows?: readonly UsageWindow[]; readonly error?: BridgeErrorKind; readonly retryAfterMs?: number };
  readonly changed?: {
    readonly why: string;
    /** The error now; "none" when rows come instead. */
    readonly error?: BridgeErrorKind | "none";
    /** By the id of today: the fields that differ, null for one that is gone. */
    readonly rows?: Readonly<Record<string, { readonly unit?: string } & Readonly<Partial<Record<Amount, number | null>>>>>;
    /** Rows of today that are gone, and rows that are new, by id. */
    readonly gone?: readonly string[];
    readonly added?: readonly string[];
    readonly unreadable?: number;
  };
};

const SLACK = 1e-9;

/** One row as the app reads it, or the kind of error for which it leaves the row out. */
function read(row: UsageWindow): Row | BridgeErrorKind {
  const { resolvedFraction, used, limit, remaining, remainingFraction, resetCredits } = row;
  const numbers = [resolvedFraction, used, limit, remaining, remainingFraction, resetCredits];
  if (numbers.some((value) => value !== undefined && !(Number.isFinite(value) && value >= 0)) || limit === 0) return "malformedPayload";
  let share = resolvedFraction;
  if (used !== undefined && limit !== undefined) {
    const ratio = used / limit;
    if (!Number.isFinite(ratio) || (share !== undefined && Math.abs(share - ratio) > SLACK)) return "malformedPayload";
    share ??= ratio;
  }
  if (remainingFraction !== undefined) {
    if (remainingFraction > 1 || (share !== undefined && Math.abs(Math.max(0, 1 - share) - remainingFraction) > SLACK)) return "malformedPayload";
    share ??= 1 - remainingFraction;
  }
  if (remaining !== undefined && limit !== undefined) {
    if (remaining > limit || (share !== undefined && Math.abs(remaining / limit - Math.max(0, 1 - share)) > SLACK)) return "malformedPayload";
  }
  if (share === undefined && [used, limit, remaining, resetCredits].every((value) => value === undefined)) return "partialPayload";
  if (row.severity !== severityForFraction(share)) return "malformedPayload";
  // A percentage has no amounts of its own, and what is left follows from the
  // used amount and the limit: neither says anything new.
  const amounts = row.unit === "percent" && share !== undefined ? {} : {
    ...(used === undefined ? {} : { used }),
    ...(limit === undefined ? {} : { limit }),
    ...(remaining === undefined || (used !== undefined && limit !== undefined) ? {} : { left: remaining }),
  };
  return {
    id: row.id, unit: row.unit, ...(share === undefined ? {} : { share }), ...amounts,
    ...(row.resetsAtMs === undefined ? {} : { resetsAtMs: row.resetsAtMs }),
  };
}

/** The app shows the good rows and counts the others; without a good one the first error stands for all. */
function shown(windows: readonly UsageWindow[]): Shown {
  const read_ = windows.map(read);
  const rows = read_.filter((row) => typeof row !== "string");
  const [error] = read_.filter((row) => typeof row === "string");
  return rows.length === 0 && error !== undefined ? { error, rows, unreadable: 0 } : { rows, unreadable: windows.length - rows.length };
}

function same(a: Row, b: Row): boolean {
  const near = (x: number | undefined, y: number | undefined, slack: number): boolean =>
    x === y || (x !== undefined && y !== undefined && Math.abs(x - y) <= slack);
  return a.unit === b.unit && near(a.resetsAtMs, b.resetsAtMs, 1)
    && (["share", "used", "limit", "left"] as const).every((name) => near(a[name], b[name], SLACK));
}

/** What must be shown now: today's rows with the differences that the case states. */
function wanted({ today, changed }: Case): Shown {
  const before = today.error === undefined ? shown(today.rows ?? []) : { error: today.error, rows: [], unreadable: 0 };
  if (changed === undefined) return before;
  const { error = before.error, rows: fields = {}, gone = [], unreadable = before.unreadable } = changed;
  for (const id of [...Object.keys(fields), ...gone]) {
    if (!before.rows.some((row) => row.id === id)) throw new Error(`"changed" names a row that is not shown today: ${id}`);
  }
  const rows = before.rows.filter(({ id }) => !gone.includes(id)).map((row): Row => {
    const now = fields[row.id] ?? {};
    const amounts: Partial<Record<Amount, number>> = {};
    for (const name of AMOUNTS) {
      const amount = now[name] === undefined ? row[name] : now[name];
      if (amount !== undefined && amount !== null) amounts[name] = amount;
    }
    return { id: row.id, unit: now.unit ?? row.unit, ...amounts };
  });
  return error === "none" || error === undefined ? { rows, unreadable } : { error, rows, unreadable };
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
      const { nowMs, today, changed } = entry;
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
      let retryAfterMs: number | undefined;
      const now = await connector.fetchUsage(input).then(
        ({ report }) => shown(report.windows),
        (error: unknown): Shown => {
          if (!(error instanceof BridgeError)) throw error;
          retryAfterMs = error.retryAfterMs;
          return { error: error.kind, rows: [], unreadable: 0 };
        },
      );
      if (changed !== undefined) expect(changed.why.trim().length, "a reason for the difference").toBeGreaterThan(20);
      const want = wanted(entry);
      const left = [...now.rows];
      const missing = want.rows.filter((row) => {
        const index = left.findIndex((candidate) => same(row, candidate));
        if (index >= 0) left.splice(index, 1);
        return index < 0;
      });
      expect({ error: now.error, missing, added: left.filter(({ id }) => !changed?.added?.includes(id)), unreadable: now.unreadable })
        .toEqual({ error: want.error, missing: [], added: [], unreadable: want.unreadable });
      for (const id of changed?.added ?? []) expect(left.map((row) => row.id)).toContain(id);
      if (today.retryAfterMs !== undefined) expect(retryAfterMs).toBe(today.retryAfterMs);
    });
  });
}
