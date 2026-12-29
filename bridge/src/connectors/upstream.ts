/**
 * The one connection between the unchanged upstream quota readers and our
 * protocol. A reader answers null for nearly every failure, so the reason is
 * taken from the HTTP calls it made.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { resolveUsedFraction } from "#upstream/usage";
import type { UpstreamCredential, UpstreamLimit, UpstreamReader } from "#upstream/usage";
import type { Fetcher } from "../dispatch";
import { BridgeError, PROTOCOL_VERSION, fractionsConsistent, isRecord, severityForFraction } from "../protocol";
import type {
  BridgeCredential,
  BridgeErrorKind,
  BridgeRequest,
  BridgeSuccessResponse,
  ReportSourceKind,
  UsageWindow,
} from "../protocol";
import { readAnswerText, retryAfterMsFrom, statusError } from "./provider-http";

/** One answer object, and whether the reader asked for a field it has. */
type AnswerWatch = { known: boolean };

const readerFields = new WeakMap<Function, ReadonlySet<string>>();

/**
 * Top-level fields the reader code reads from the parsed answer, including a
 * field a copy names only after a path that a limit-less answer never takes.
 * Taken from the function's own source: no list is kept by hand.
 */
function fieldsReaderKnows(fetchUsage: Function): ReadonlySet<string> {
  const cached = readerFields.get(fetchUsage);
  if (cached !== undefined) return cached;
  const fields = new Set<string>();
  const source = Function.prototype.toString.call(fetchUsage);
  const roots = new Set<string>();
  const answerAssignment = /\b([A-Za-z_$][\w$]*)\s*(?::[^=;\n]+)?=\s*[^;\n]*?await\s+[^;\n]*?\.json\(\)/g;
  for (const match of source.matchAll(answerAssignment)) roots.add(match[1]!);
  let grew = true;
  while (grew) {
    grew = false;
    const assign = /\b([A-Za-z_$][\w$]*)\s*(?::[^=;\n]+)?=\s*([A-Za-z_$][\w$]*)\b/g;
    for (const match of source.matchAll(assign)) {
      if (roots.has(match[2]!) && !roots.has(match[1]!)) { roots.add(match[1]!); grew = true; }
    }
  }
  if (roots.size > 0) {
    const names = [...roots].map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const access = new RegExp(`\\b(?:${names.join("|")})\\s*(?:\\?\\.|\\.)\\s*([A-Za-z_$][\\w$]*)`, "g");
    for (const match of source.matchAll(access)) fields.add(match[1]!);
    const indexed = new RegExp(`\\b(?:${names.join("|")})\\s*\\[\\s*["']([^"']+)["']\\s*\\]`, "g");
    for (const match of source.matchAll(indexed)) fields.add(match[1]!);
  }
  readerFields.set(fetchUsage, fields);
  return fields;
}

const answerTexts = new AsyncLocalStorage<Map<string, unknown>>();
const nativeJsonParse = JSON.parse;
let jsonParseHookCount = 0;

/** Lets a reader's own JSON.parse(await response.text()) see the tracked answer for that body. */
function holdJsonParseHook(): () => void {
  if (jsonParseHookCount === 0) {
    JSON.parse = function (text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown): unknown {
      if (typeof text === "string" && reviver === undefined) {
        const tracked = answerTexts.getStore()?.get(text);
        if (tracked !== undefined) return tracked;
      }
      return reviver === undefined ? nativeJsonParse(text) : nativeJsonParse(text, reviver);
    } as typeof JSON.parse;
  }
  jsonParseHookCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    jsonParseHookCount -= 1;
    if (jsonParseHookCount === 0) JSON.parse = nativeJsonParse;
  };
}

/**
 * Wraps one parsed answer so a field the reader asks for by name is recorded
 * when the answer has it. Walking every key (Object.keys, entries, spread,
 * JSON.stringify, for-in) does not make a key known.
 */
function trackAnswer(answer: Record<string, unknown>, onKnown: () => void): Record<string, unknown> {
  const proxies = new WeakMap<object, unknown>();
  const wrap = (value: unknown): unknown => {
    if (typeof value !== "object" || value === null) return value;
    const seen = proxies.get(value);
    if (seen !== undefined) return seen;
    const array = Array.isArray(value);
    let pending: string[] = [];
    let scheduled = false;
    const proxy = new Proxy(value, {
      get(target, property) {
        if (!array && typeof property === "string") {
          if (pending.length > 0 && pending[0] === property) {
            pending.shift();
          } else if (property !== "toJSON" && property !== "then" && Object.hasOwn(target, property)) {
            onKnown();
          }
        }
        return wrap(Reflect.get(target, property, target));
      },
      ownKeys(target) {
        const keys = Reflect.ownKeys(target);
        if (!array) {
          pending = keys.filter((key): key is string => typeof key === "string");
          if (!scheduled) {
            scheduled = true;
            queueMicrotask(() => { scheduled = false; pending = []; });
          }
        }
        return keys;
      },
      getOwnPropertyDescriptor(target, property) {
        return Reflect.getOwnPropertyDescriptor(target, property);
      },
    });
    proxies.set(value, proxy);
    return proxy;
  };
  return wrap(answer) as Record<string, unknown>;
}

/** A matching Response whose json()/text() hand out the tracked answer. */
function trackedResponse(response: Response, answer: unknown, text: string): Response {
  const json = async (): Promise<unknown> => answer;
  const readText = async (): Promise<string> => {
    answerTexts.getStore()?.set(text, answer);
    return text;
  };
  let wrapped: Response;
  wrapped = new Proxy(response, {
    get(target, property) {
      if (property === "json") return json;
      if (property === "text") return readText;
      if (property === "clone") return () => wrapped;
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return wrapped;
}

/** A call that limits depend on. */
export type LimitCall = {
  /**
   * Calls with the same name serve the same limits, and the last one counts:
   * a second try, another address for the same answer, a session lookup.
   * Without a name the call only adds to other limits, and its failure is not
   * counted.
   */
  readonly limit?: string;
  /**
   * The failures of this call that decide the whole refresh, also beside good
   * limits: every one of the main call, or HTTP statuses that hold for all
   * calls. Nothing more is asked then. The other calls only add.
   */
  readonly ends?: "always" | readonly number[];
  /**
   * The limit this call stands in for. Its failure counts beside that of this
   * call, until limits have come.
   */
  readonly insteadOf?: string;
  /** What is wrong in an answer with HTTP 200, such as a refused login or no plan. */
  readonly problem?: (answer: unknown) => BridgeErrorKind | undefined;
};

export async function fetchUpstreamUsage(input: {
  readonly reader: UpstreamReader;
  readonly request: BridgeRequest;
  readonly fetcher: Fetcher;
  readonly nowMs: number;
  readonly connectorVersion: string;
  readonly sourceKind: ReportSourceKind;
  /** Named in error messages, for example "Synthetic quotas". */
  readonly endpointLabel: string;
  /** What the reader needs beyond the token. */
  readonly credentialFields?: Pick<UpstreamCredential, "accountId" | "email" | "orgId" | "enterpriseUrl" | "apiEndpoint">;
  readonly baseUrl?: string;
  /** Ends with the whole refresh, for a provider that has already spent time on renewing the login. */
  readonly signal?: AbortSignal;
  /**
   * Describes each address the reader calls; undefined for an extra one, such
   * as a name or a plan. Nothing of its answer is passed on, so it is not
   * asked at all. Without it every address has limits of its own.
   */
  readonly limitCall?: (url: string) => LimitCall | undefined;
}): Promise<BridgeSuccessResponse> {
  const { reader, request, endpointLabel, limitCall = (url: string): LimitCall => ({ limit: url }) } = input;
  if (request.providerId !== reader.id) {
    throw new BridgeError("invalidProvider", `unsupported provider: ${request.providerId}`);
  }
  const { credential } = request;
  if (credential === undefined || credential.kind === "none") {
    throw new BridgeError("missingCredential", `${endpointLabel} requires a credential`);
  }

  const deadline = input.signal ?? AbortSignal.timeout(Math.max(1, request.deadlineAtMs - input.nowMs));
  if (deadline.aborted) throw new BridgeError("timeout", `${endpointLabel} request timed out`);
  const over = new AbortController();
  const signal = AbortSignal.any([deadline, over.signal]);
  // By limit. Only what its own calls have seen decides the outcome.
  const failures = new Map<string, BridgeError>();
  const replaced = new Set<string>();
  let calls = 0;
  // What decides the refresh: a failed main call at once. A refusal of another
  // call lets those on their way answer: the main call may fail, or one of them
  // name a longer wait.
  const ends: BridgeError[] = [];
  const mainFailed = Promise.withResolvers<null>();
  let mainAnswered = false;
  let known = false;
  const watches: AnswerWatch[] = [];
  const readerKnownFields = fieldsReaderKnows(reader.fetchUsage);
  let decided: BridgeError | undefined;
  let late: BridgeError | undefined;
  const fetch = async (target: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = target instanceof Request ? target.url : String(target);
    const call = limitCall(url);
    if (call === undefined) return new Response(null, { status: 404 });
    if (ends.length > 0) throw new DOMException("the refresh is over", "AbortError");
    const fail = (error: BridgeError, status?: number): void => {
      if (call.limit !== undefined) {
        failures.set(call.limit, error);
        if (error.kind === "timeout" && deadline.aborted) late ??= error;
      }
      if (call.ends !== "always" && (status === undefined || !call.ends?.includes(status))) return;
      ends.push(error);
      if (call.ends === "always") {
        decided ??= error;
        mainFailed.resolve(null);
      }
    };
    calls += 1;
    let response: Response;
    try {
      response = await input.fetcher(url, {
        ...init,
        // A login never travels to another host by a redirect.
        redirect: init.redirect === "error" ? "error" : "manual",
        signal: init.signal ? AbortSignal.any([init.signal, signal]) : signal,
      });
    } catch (error) {
      fail(callError(error, endpointLabel));
      throw error;
    }
    if (!response.ok) {
      fail(statusError(response, endpointLabel), response.status);
      // The status says it all; the rest of the answer may never come.
      void response.body?.cancel().catch(() => undefined);
      return new Response(null, { status: response.status, headers: response.headers });
    }
    // The reader drops the limits of an answer it cannot use without a word.
    const peek = response.clone();
    let answer: unknown;
    let rawText = "";
    try {
      rawText = await readAnswerText(peek.body, endpointLabel);
      answer = JSON.parse(rawText);
    } catch (error) {
      if (error instanceof BridgeError) {
        // Too large for us to read: the reader must not read it either.
        void peek.body?.cancel().catch(() => undefined);
        void response.body?.cancel().catch(() => undefined);
        fail(error);
        return new Response(null, { status: 413 });
      }
      fail(callError(error, endpointLabel));
      return response;
    }
    const problem = call.problem?.(answer);
    if (problem !== undefined) {
      const retryAfterMs = problem === "rateLimited" ? retryAfterMsFrom(response.headers) : undefined;
      fail(new BridgeError(
        problem,
        `${endpointLabel} answered without usable limits`,
        retryAfterMs === undefined ? undefined : { retryAfterMs },
      ));
      return response;
    }
    if (call.ends === "always") mainAnswered = true;
    if (call.limit !== undefined) failures.delete(call.limit);
    if (call.insteadOf !== undefined) replaced.add(call.insteadOf);
    if (!isRecord(answer)) {
      fail(new BridgeError("malformedPayload", `${endpointLabel} returned an answer that cannot be read`));
      return response;
    }
    const watch: AnswerWatch = { known: false };
    watches.push(watch);
    for (const field of readerKnownFields) {
      if (Object.hasOwn(answer, field)) { watch.known = true; known = true; break; }
    }
    const tracked = trackAnswer(answer, () => {
      if (watch.known) return;
      watch.known = true;
      known = true;
    });
    void response.body?.cancel().catch(() => undefined);
    return trackedResponse(response, tracked, rawText);
  };

  // A reader throws only for a refused login or an answer it cannot read. Both
  // are named below, without its text: that may quote the server's answer.
  const releaseJsonParse = holdJsonParseHook();
  let report: Awaited<ReturnType<UpstreamReader["fetchUsage"]>> | null;
  try {
    const read = answerTexts.run(new Map(), () => reader
      .fetchUsage(
        {
          provider: request.providerId,
          credential: upstreamCredential(credential, input.credentialFields),
          ...(input.baseUrl === undefined ? {} : { baseUrl: input.baseUrl }),
          signal,
        },
        // The app decides when to ask again. An aborted wait ends a reader's own
        // second try, and the failure it has seen stays the reason.
        { fetch, retryWait: () => Promise.reject(new DOMException("asked once per refresh", "AbortError")) },
      )
      .catch(() => null));
    report = await Promise.race([read, mainFailed.promise]);
  } finally {
    releaseJsonParse();
  }
  over.abort();

  // Beside a rate limit of the main call another one may name a longer wait.
  const end = decided?.kind === "rateLimited" ? [...ends].sort(first)[0] : decided ?? ends.find(isRefusal) ?? [...ends].sort(first)[0];
  if (end !== undefined) throw end;
  // Of two that count the same the later one: it was asked because of the first.
  // A main call that was answered has proved the login, whoever else refuses it.
  const [failure] = [...failures.values()].reverse().filter((error) => !mainAnswered || !isRefusal(error)).sort(first);
  if (report === null || report.limits.length === 0) {
    if (failure?.kind === "rateLimited") throw failure;
    if (late !== undefined) throw late;
    if (failure !== undefined) throw failure;
    // The service has answered well, and the reader found no limit in it.
    if (known || (report !== null && watches.length === 0)) throw new BridgeError("noData", `${endpointLabel} contained no usage limits`);
    if (deadline.aborted) throw new BridgeError("timeout", `${endpointLabel} request timed out`);
    if (calls === 0) throw new BridgeError("authRequired", `${endpointLabel} cannot use the stored login`);
    throw new BridgeError("malformedPayload", `${endpointLabel} returned an answer that cannot be read`);
  }
  // Time ran out before all limits were there: half a report would hide that.
  if (late !== undefined) throw late;
  // An account without such a limit has lost nothing.
  const lost = [...failures].filter(([limit, { kind }]) => kind !== "noData" && !replaced.has(limit));

  return {
    schemaVersion: PROTOCOL_VERSION,
    requestId: request.requestId,
    providerId: request.providerId,
    connectorId: request.connectorId,
    accountRef: request.accountRef,
    status: "ok",
    completedAtMs: input.nowMs,
    report: {
      productKind: "quota",
      sourceKind: input.sourceKind,
      fetchedAtMs: input.nowMs,
      connectorVersion: input.connectorVersion,
      windows: [...report.limits.map(usageWindow), ...lost.map(lostWindow)],
    },
  };
}

/** Without the text of the error, which may quote the address. */
function callError(error: unknown, endpointLabel: string): BridgeError {
  const name = error instanceof Error ? error.name : "";
  if (name === "AbortError" || name === "TimeoutError") return new BridgeError("timeout", `${endpointLabel} request timed out`);
  if (name === "SyntaxError") return new BridgeError("malformedPayload", `${endpointLabel} returned a non-JSON body`);
  return new BridgeError("transport", `network failure contacting ${endpointLabel}`);
}

/**
 * Which failure names the reason when several limits failed: a waiting time
 * must be kept, the longest one, and a login is refused only when nothing
 * else went wrong.
 */
function first(a: BridgeError, b: BridgeError): number {
  return precedence(a) - precedence(b) || (b.retryAfterMs ?? -1) - (a.retryAfterMs ?? -1);
}

function isRefusal({ kind }: BridgeError): boolean {
  return kind === "authRequired" || kind === "permissionDenied";
}

function precedence(error: BridgeError): number {
  const { kind } = error;
  if (kind === "rateLimited") return 0;
  return kind === "noData" ? 3 : isRefusal(error) ? 2 : 1;
}

/** Field by field, so that nothing else, such as a refresh token, reaches a reader. */
function upstreamCredential(
  credential: Exclude<BridgeCredential, { kind: "none" }>,
  { accountId, email, orgId, enterpriseUrl, apiEndpoint }: Partial<UpstreamCredential> = {},
): UpstreamCredential {
  const fields = {
    ...(accountId === undefined ? {} : { accountId }),
    ...(email === undefined ? {} : { email }),
    ...(orgId === undefined ? {} : { orgId }),
    ...(enterpriseUrl === undefined ? {} : { enterpriseUrl }),
    ...(apiEndpoint === undefined ? {} : { apiEndpoint }),
  };
  if (credential.kind !== "oauth") return { type: "api_key", apiKey: credential.secret, ...fields };
  // Without its age: the provider renews a login before, and the service decides whether it takes it.
  return { type: "oauth", accessToken: credential.oauth.access, ...fields };
}

/**
 * Stands for limits that did not come. It has no amount, so the app counts it
 * as a limit that could not be read.
 */
function lostWindow(_failure: unknown, index: number): UsageWindow {
  return { id: `unread:${index + 1}`, unit: "unknown", severity: "unknown" };
}

/**
 * One upstream limit as a row. The app refuses a row whose amounts contradict
 * its fraction, and upstream caps the fraction at 1 or takes it from a more
 * exact field, so amounts that disagree are left out: an impossible remaining
 * is left out and an overflowing share is capped at used up. A row left without
 * any amount the app counts as one that could not be read.
 */
function usageWindow({ id, label, window, amount }: UpstreamLimit): UsageWindow {
  const { used, limit, remaining, unit } = amount;
  const reset = window?.resetLabel === undefined && window?.resetsAt !== undefined ? { resetsAtMs: Math.round(window.resetsAt) } : {};
  // The app refuses a row with a negative or over-limit remaining; leave it out.
  const usableRemaining = remaining !== undefined && Number.isFinite(remaining) && remaining >= 0
    && (limit === undefined || remaining <= limit) ? remaining : undefined;
  // Upstream makes a healthy share of less than nothing, or of 42 out of 0.
  if ((used ?? 0) < 0 || (limit ?? 0) < 0 || (limit === 0 && (used ?? 0) > 0 && (amount.usedFraction ?? 0) < 1)) {
    return {
      id, label, unit: "unknown", severity: "unknown", ...reset,
      ...(used === undefined ? {} : { used }),
      ...(limit === undefined ? {} : { limit }),
      ...(usableRemaining === undefined ? {} : { remaining: usableRemaining }),
    };
  }
  const ratio = used !== undefined && limit !== undefined && limit > 0 ? used / limit : undefined;
  // Without a used amount the stated share can only be judged against the
  // remaining; an unusable remaining makes the whole answer inconsistent, so no
  // share is sent and the row reads unknown (as before the guard).
  const shareUsable = used !== undefined || remaining === undefined || usableRemaining !== undefined;
  const stated = shareUsable ? resolveUsedFraction({ id, label, amount }) : undefined;
  // The app needs a finite share: recover an exact overage only from a finite
  // ratio, and keep an overflow share at 1 (used up), as upstream caps it.
  const exact = ratio !== undefined && Number.isFinite(ratio) && ratio > 1 && stated === 1 ? ratio : stated;
  const fraction = exact !== undefined && !Number.isFinite(exact) ? (exact > 0 ? 1 : undefined) : exact;
  const usedFits = ratio === undefined || fraction === undefined || fractionsConsistent(fraction, ratio, 1);
  const remainingFits = usableRemaining !== undefined
    && (limit === undefined || limit <= 0 || fraction === undefined
      || fractionsConsistent(Math.max(0, 1 - fraction), usableRemaining, limit));
  return {
    id,
    label,
    unit: unit === "kwh" ? "unknown" : unit,
    severity: severityForFraction(fraction),
    ...(fraction === undefined ? {} : { resolvedFraction: fraction }),
    ...(used === undefined || !usedFits ? {} : { used }),
    // The app refuses a limit of 0, also beside an exact share.
    ...(limit === undefined || (limit === 0 && fraction !== undefined) ? {} : { limit }),
    ...(remainingFits && usableRemaining !== undefined ? { remaining: usableRemaining } : {}),
    ...reset,
  };
}
