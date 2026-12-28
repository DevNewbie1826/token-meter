import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { BridgeError } from "../src/protocol-core";
import { callProviderHttp, type Fetcher } from "../src/connectors/provider-http";

const signal = new AbortController().signal;
const response = (status: number, body: unknown = {}) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
const call = (fetcher: Fetcher, options: Partial<Parameters<typeof callProviderHttp>[0]> = {}) =>
  callProviderHttp({ call: { url: "https://provider.test/usage" }, fetcher, signal, endpointLabel: "usage endpoint", ...options });

function errorOf(promise: Promise<unknown>): Promise<BridgeError> {
  return promise.then(() => { throw new Error("expected failure"); }, (error) => error as BridgeError);
}

const retryAfterError = (retryAfter: string | null, options: Partial<Parameters<typeof callProviderHttp>[0]> = {}) =>
  errorOf(call(async () => new Response("", {
    status: 429,
    headers: retryAfter === null ? {} : { "retry-after": retryAfter },
  }), options));

describe("callProviderHttp", () => {
  test("returns status, headers, and deferred JSON", async () => {
    const body = response(200, { ok: true });
    const result = await call(async () => body);
    expect(result.status).toBe(200);
    expect(result.headers.get("content-type")).toContain("json");
    expect(body.bodyUsed).toBe(false);
    expect(await result.json()).toEqual({ ok: true });
    expect(body.bodyUsed).toBe(true);
  });

  test.each([undefined, "follow", "manual", "error"] as const)("honors redirect policy %s with real fetch", async (redirect) => {
    const paths: string[] = [];
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
      const path = new URL(request.url).pathname;
      paths.push(path);
      return path === "/redirect"
        ? new Response(null, { status: 302, headers: { location: "/target" } })
        : Response.json({ ok: true });
    } });
    try {
      const pending = call(fetch, {
        call: { url: new URL("/redirect", server.url).href, ...(redirect === undefined ? {} : { redirect }) },
        signal: AbortSignal.timeout(2000),
        acceptedStatuses: [302],
      });
      if (redirect === "error") {
        const error = await errorOf(pending);
        expect(error).toBeInstanceOf(BridgeError);
        expect(error.kind).toBe("transport");
        expect(paths).toEqual(["/redirect"]);
      } else {
        const result = await pending;
        if (redirect === "manual") {
          expect(result.status).toBe(302);
          expect(result.headers.get("location")).toBe("/target");
          expect(paths).toEqual(["/redirect"]);
        } else {
          expect(result.status).toBe(200);
          expect(await result.json()).toEqual({ ok: true });
          expect(paths).toEqual(["/redirect", "/target"]);
        }
      }
    } finally {
      await server.stop(true);
      expect(server.pendingRequests).toBe(0);
    }
  });

  test.each([
    [401, "authRequired"],
    [403, "permissionDenied"],
    [500, "upstreamError"],
    [503, "upstreamError"],
  ] as const)("maps HTTP %d to %s", async (status, kind) => {
    const error = await errorOf(call(async () => response(status)));
    expect(error.kind).toBe(kind);
    expect(error.message).toContain("usage endpoint");
  });

  test("maps 429 and parses Retry-After seconds as milliseconds", async () => {
    const error = await errorOf(call(async () => new Response("", { status: 429, headers: { "retry-after": "1.25" } })));
    expect(error.kind).toBe("rateLimited");
    expect(error.retryAfterMs).toBe(1250);
  });

  test("allows a status map override", async () => {
    const error = await errorOf(call(async () => response(401), { statusMap: { 401: "permissionDenied" } }));
    expect(error.kind).toBe("permissionDenied");
  });

  test.each(["AbortError", "TimeoutError"])("maps DOMException %s to timeout and redacts secrets", async (name) => {
    const error = await errorOf(call(async () => {
      throw new DOMException("token-secret failed", name);
    }, { extraSecrets: ["token-secret"] }));
    expect(error.kind).toBe("timeout");
    expect(error.message).toContain("[redacted]");
    expect(error.message).not.toContain("token-secret");
  });

  test.each(["AbortError", "TimeoutError"])("classifies real in-flight fetch cancellation with %s", async (name) => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const controller = new AbortController();
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() {
      started.resolve();
      await release.promise;
      return Response.json({ ok: true });
    } });
    const deadline = setTimeout(() => controller.abort(new Error("test deadline exceeded")), 2000);
    try {
      const pending = errorOf(call(fetch, { call: { url: server.url.href }, signal: controller.signal }));
      await Promise.race([started.promise, pending.then(() => { throw new Error("request settled before cancellation"); })]);
      controller.abort(new DOMException("cancelled", name));
      const error = await pending;
      expect(error).toBeInstanceOf(BridgeError);
      expect(error.kind).toBe("timeout");
    } finally {
      clearTimeout(deadline);
      controller.abort();
      release.resolve();
      await server.stop(true);
      expect(server.pendingRequests).toBe(0);
    }
  });

  test.each(["AbortError", "TimeoutError"])("classifies real deferred JSON cancellation with %s", async (name) => {
    const received = Promise.withResolvers<Response>();
    const expired = Promise.withResolvers<never>();
    const controller = new AbortController();
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
      return new Response(new ReadableStream<Uint8Array>({ start(stream) {
        stream.enqueue(new TextEncoder().encode('{"pending":'));
      } }), { headers: { "content-type": "application/json" } });
    } });
    const deadline = setTimeout(() => expired.reject(new Error("test deadline exceeded")), 2000);
    try {
      const result = await Promise.race([call(async (url, init) => {
        const body = await fetch(url, init);
        received.resolve(body);
        return body;
      }, { call: { url: server.url.href }, signal: controller.signal, extraSecrets: ["token-secret"] }), expired.promise]);
      const body = await received.promise;
      expect(result.status).toBe(200);
      expect(body.bodyUsed).toBe(false);
      const pending = errorOf(result.json());
      expect(body.bodyUsed).toBe(true);
      controller.abort(new DOMException("token-secret cancelled", name));
      const error = await Promise.race([pending, expired.promise]);
      expect(error).toBeInstanceOf(BridgeError);
      expect(error.kind).toBe("timeout");
      expect(error.message).not.toContain("token-secret");
    } finally {
      clearTimeout(deadline);
      controller.abort();
      await server.stop(true);
      expect(server.pendingRequests).toBe(0);
    }
  });

  test("maps network failures to transport", async () => {
    const error = await errorOf(call(async () => { throw new Error("token-secret offline"); }, { extraSecrets: ["token-secret"] }));
    expect(error.kind).toBe("transport");
    expect(error.message).toContain("[redacted]");
    expect(error.message).not.toContain("token-secret");
  });

  test("throws malformedPayload only when JSON is read", async () => {
    const result = await call(async () => new Response("not json", { status: 200 }));
    expect(result.status).toBe(200);
    const error = await errorOf(result.json());
    expect(error.kind).toBe("malformedPayload");
    expect(error.message).toContain("usage endpoint");
  });
});

describe("Retry-After parsing", () => {
  beforeEach(() => {
    setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
  });

  afterEach(() => {
    setSystemTime();
  });

  test.each([
    ["30", 30_000],
    ["0", 0],
  ] as const)("parses Retry-After seconds %p as %d ms", async (header, expected) => {
    const error = await retryAfterError(header);
    expect(error.kind).toBe("rateLimited");
    expect(error.retryAfterMs).toBe(expected);
  });

  test.each([
    ["IMF-fixdate", "Fri, 02 Jan 2026 03:04:05 GMT", 97_445_000],
    ["rfc850", "Friday, 02-Jan-26 03:04:05 GMT", 97_445_000],
    ["rfc850 next year", "Friday, 01-Jan-27 00:00:00 GMT", 31_536_000_000],
    ["rfc850 exactly 50 years ahead", "Wednesday, 01-Jan-76 00:00:00 GMT", 1_577_836_800_000],
    ["asctime space-padded day", "Fri Jan  2 03:04:05 2026", 97_445_000],
    ["asctime two-digit day", "Mon Jan 12 00:00:00 2026", 950_400_000],
    ["far-future IMF-fixdate", "Fri, 31 Dec 9999 23:59:59 GMT", 251_635_075_199_000],
  ] as const)("parses %s Retry-After against the current time", async (_label, header, expected) => {
    const error = await retryAfterError(header);
    expect(error.kind).toBe("rateLimited");
    expect(error.retryAfterMs).toBe(expected);
  });

  test.each([
    ["IMF-fixdate", "Sun, 06 Nov 1994 08:49:37 GMT"],
    ["rfc850 rolled past", "Saturday, 01-Jan-77 00:00:00 GMT"],
    ["asctime", "Sun Nov  6 08:49:37 1994"],
    ["current instant", "Thu, 01 Jan 2026 00:00:00 GMT"],
  ] as const)("returns zero wait for past or current %s Retry-After", async (_label, header) => {
    const error = await retryAfterError(header);
    expect(error.kind).toBe("rateLimited");
    expect(error.retryAfterMs).toBe(0);
  });

  test.each([
    ["missing", null],
    ["empty", ""],
    ["whitespace", "   "],
    ["words", "soon"],
    ["negative", "-5"],
    ["plus sign", "+5"],
    ["scientific notation", "1e3"],
    ["hex", "0x10"],
    ["infinity", "Infinity"],
    ["nan", "NaN"],
    ["unit suffix", "5s"],
    ["list", "1, 2"],
    ["leading dot", ".5"],
    ["trailing dot", "5."],
  ] as const)("ignores nonsense Retry-After %s", async (_label, header) => {
    const error = await retryAfterError(header);
    expect(error.kind).toBe("rateLimited");
    expect(error.retryAfterMs).toBeUndefined();
  });

  test.each([
    ["wrong zone", "Sun, 06 Nov 1994 08:49:37 UTC"],
    ["lowercase", "sun, 06 nov 1994 08:49:37 GMT"],
    ["extra internal space", "Sun,  06 Nov 1994 08:49:37 GMT"],
    ["missing GMT", "Fri, 02 Jan 2026 03:04:05"],
    ["invalid calendar day", "Sun, 31 Feb 2026 00:00:00 GMT"],
    ["non-leap Feb 29", "Sun, 29 Feb 2026 00:00:00 GMT"],
    ["invalid hour", "Fri, 02 Jan 2026 24:00:00 GMT"],
    ["invalid minute", "Fri, 02 Jan 2026 03:60:00 GMT"],
    ["invalid second", "Fri, 02 Jan 2026 03:04:61 GMT"],
    ["rfc850 four-digit year", "Friday, 02-Jan-2026 03:04:05 GMT"],
    ["rfc850 abbreviated weekday", "Fri, 02-Jan-26 03:04:05 GMT"],
    ["asctime single-space day", "Fri Jan 2 03:04:05 2026"],
    ["asctime padded two-digit day", "Fri Jan  02 03:04:05 2026"],
    ["asctime two-digit year", "Fri Jan  2 03:04:05 26"],
    ["trailing junk", "Fri, 02 Jan 2026 03:04:05 GMT extra"],
  ] as const)("ignores malformed HTTP-date Retry-After %s", async (_label, header) => {
    const error = await retryAfterError(header);
    expect(error.kind).toBe("rateLimited");
    expect(error.retryAfterMs).toBeUndefined();
  });

  test.each([
    ["integer overflow", "999999999999999999999999999999"],
    ["decimal overflow", "9007199254741.5"],
  ] as const)("bounds absurd Retry-After %s to the wire safe-integer limit", async (_label, header) => {
    const error = await retryAfterError(header);
    expect(error.kind).toBe("rateLimited");
    expect(error.retryAfterMs).toBe(9_007_199_254_740_991);
  });

  test("bounds an absurdly long Retry-After digit string to the wire safe-integer limit", async () => {
    const error = await retryAfterError("9".repeat(400));
    expect(error.kind).toBe("rateLimited");
    expect(error.retryAfterMs).toBe(9_007_199_254_740_991);
  });

  test("reads an HTTP-date Retry-After when a status map marks another status rateLimited", async () => {
    const error = await errorOf(call(async () => new Response("", {
      status: 403,
      headers: { "retry-after": "Fri, 02 Jan 2026 03:04:05 GMT" },
    }), { statusMap: { 403: "rateLimited" } }));
    expect(error.kind).toBe("rateLimited");
    expect(error.retryAfterMs).toBe(97_445_000);
  });
});
