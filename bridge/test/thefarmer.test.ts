import { expect, test } from "bun:test";
import "../src/providers/index";
import { lookupConnector } from "../src/dispatch";
import { runLoginSession } from "../src/cli";
import { loginTheFarmer, thefarmerAuth, thefarmerConnector } from "../src/providers/thefarmer";
import { BridgeError } from "../src/protocol";
import type { Fetcher } from "../src/connectors/provider-http";
import { buildLoginRequest, buildUsageRequest, readFixtureSource } from "./helpers";

const NOW = 1787011200500;
const KEY = "thefarmer-fixture-only-key";
const URL = "https://api.thefarmer.dev/v1/quota";
const request = buildUsageRequest({ providerId: "thefarmer", connectorId: "thefarmer", credential: { kind: "apiKey", secret: KEY } });
const sample = readFixtureSource("thefarmer-usage.json");

async function usage(fetcher: Fetcher) {
  const connector = lookupConnector("thefarmer");
  if (connector === undefined) throw new BridgeError("invalidProvider", "No TheFarmer usage connector registered");
  return await connector.fetchUsage({ request, fetcher, nowMs: NOW });
}

test("returns four rows from a recorded answer with two farms", async () => {
  // Given
  const fetcher: Fetcher = async () => new Response(sample);
  // When
  const result = await usage(fetcher);
  // Then: B10: two farms -> one 5-hour and one weekly row each, with farm names.
  expect(result.report.windows.map(row => row.label)).toEqual([
    "North Field", "North Field", "South Field", "South Field",
  ]);
  expect(result.report.windows.map(row => row.windowSeconds)).toEqual([18_000, 604_800, 18_000, 604_800]);
  expect(result.report.windows.map(row => row.id)).toEqual([
    "thefarmer:North%20Field:5h", "thefarmer:North%20Field:weekly",
    "thefarmer:South%20Field:5h", "thefarmer:South%20Field:weekly",
  ]);
  // C10: remaining 37% is shown as used 63%.
  expect(result.report.windows[1]?.resolvedFraction).toBe(0.63);
  expect(result.report.windows.map(row => row.resolvedFraction)).toEqual([0.38, 0.63, 0.95, 0.2]);
  expect(result.report.windows.map(row => row.severity)).toEqual(["ok", "ok", "critical", "ok"]);
  // Reset times: weekly uses next_reset_at; 5-hour omits the best-seat reset.
  expect(result.report.windows[0]).not.toHaveProperty("resetsAtMs");
  expect(result.report.windows[1]?.resetsAtMs).toBe(Date.parse("2027-01-04T00:00:00Z"));
  expect(result.report.windows[2]).not.toHaveProperty("resetsAtMs");
  expect(result.report.windows[3]?.resetsAtMs).toBe(Date.parse("2027-01-04T09:00:00+09:00"));
});

test("returns the exact quota report with connector metadata for a one-farm answer", async () => {
  // Given
  const fetcher = bodyFetcher({ farms: [{ farm: "Solo", five_hour: { remaining_percent: 62 }, weekly: { remaining_percent: 37 } }] });
  // When
  const result = await usage(fetcher);
  // Then
  expect(result).toEqual({
    schemaVersion: "1.3.0", requestId: request.requestId, providerId: "thefarmer",
    connectorId: "thefarmer", accountRef: request.accountRef, status: "ok", completedAtMs: NOW,
    report: { productKind: "quota", sourceKind: "firstPartyApi", fetchedAtMs: NOW, connectorVersion: "thefarmer-1", windows: [
      { id: "thefarmer:Solo:5h", label: "Solo", windowSeconds: 18_000, unit: "percent", resolvedFraction: 0.38, severity: "ok" },
      { id: "thefarmer:Solo:weekly", label: "Solo", windowSeconds: 604_800, unit: "percent", resolvedFraction: 0.63, severity: "ok" },
    ] },
  });
});

test("returns invalidRequest through the CLI auth route when the key is blank", async () => {
  // Given
  const input = JSON.stringify(buildLoginRequest({ providerId: "thefarmer", inputs: { apiKey: "   " },
    requestedAtMs: Date.now(), deadlineAtMs: Date.now() + 10000 }));
  const lines = [input];
  const output: string[] = [];
  // When
  const exitCode = await runLoginSession({
    readLine: async () => lines.shift(), writeOutput: line => { output.push(line); },
    writeEvent: () => undefined, closeInput: () => undefined,
  });
  // Then
  expect(exitCode).toBe(1);
  const result: unknown = JSON.parse(output.join(""));
  expect(result).toMatchObject({ providerId: "thefarmer", status: "error", error: { kind: "invalidRequest" } });
});

const baseRow = { farm: "North Field", five_hour: { remaining_percent: 62 }, weekly: { remaining_percent: 37 } };
const bodyFetcher = (body: unknown): Fetcher => async () => Response.json(body);
const authEvents: import("../src/dispatch").AuthEvents = { onEvent: () => undefined };
const login = (fetcher: Fetcher, signal = new AbortController().signal) =>
  loginTheFarmer("apiKey", { apiKey: `  ${KEY}  ` }, authEvents, signal, { fetcher });

for (const [operation, execute] of [["usage", usage], ["login", login]] as const) {
  test(`sends the required authenticated GET when ${operation} receives a valid payload`, async () => {
    // Given
    const calls: { readonly url: string; readonly init: RequestInit }[] = [];
    const fetcher: Fetcher = async (url, init) => { calls.push({ url, init }); return new Response(sample); };
    // When
    await execute(fetcher);
    // Then
    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call?.url).toBe(URL);
    expect(call?.init.method).toBe("GET");
    expect(call?.init.body).toBeUndefined();
    const headers = new Headers(call?.init.headers);
    expect(headers.get("x-api-key")).toBe(KEY);
    expect(headers.get("authorization")).toBeNull();
    expect(call?.init.signal).toBeInstanceOf(AbortSignal);
  });
  for (const [status, kind] of [[401, "authRequired"], [403, "permissionDenied"], [429, "rateLimited"], [500, "upstreamError"]] as const) {
    test(`returns ${kind} when ${operation} receives HTTP ${status}`, async () => {
      // Given
      const fetcher: Fetcher = async () => new Response(KEY, { status, headers: { "retry-after": "30" } });
      // When
      const result = execute(fetcher);
      // Then
      await expect(result).rejects.toMatchObject({ kind, ...(status === 429 ? { retryAfterMs: 30000 } : {}) });
      await expect(result).rejects.not.toHaveProperty("message", expect.stringContaining(KEY));
    });
  }
  for (const malformed of [null, {}, { farms: null }, { farms: "none" }]) {
    test(`returns malformedPayload when ${operation} receives invalid structure: ${JSON.stringify(malformed)}`, async () => {
      // Given
      const fetcher = bodyFetcher(malformed);
      // When
      const result = execute(fetcher);
      // Then
      await expect(result).rejects.toMatchObject({ kind: "malformedPayload" });
    });
  }
  test(`returns malformedPayload when ${operation} receives invalid JSON`, async () => {
    // Given
    const fetcher: Fetcher = async () => new Response("not-json");
    // When
    const result = execute(fetcher);
    // Then
    await expect(result).rejects.toMatchObject({ kind: "malformedPayload" });
  });
  test(`redacts transport details when ${operation} fails with a credential-bearing error`, async () => {
    // Given
    const fetcher: Fetcher = async () => { throw new TypeError(`request failed: ${KEY}`); };
    // When
    const result = execute(fetcher);
    // Then
    await expect(result).rejects.toMatchObject({ kind: "transport" });
    await expect(result).rejects.not.toHaveProperty("message", expect.stringContaining(KEY));
  });
  for (const method of ["browser", "device"] as const) {
    test(`rejects unsupported auth when method is ${method}`, async () => {
      // Given / When
      const result = thefarmerAuth.login(method, {}, authEvents, new AbortController().signal);
      // Then
      await expect(result).rejects.toMatchObject({ kind: "invalidRequest" });
    });
  }
  test(`makes no HTTP call when login is already cancelled`, async () => {
    // Given
    let calls = 0;
    const fetcher: Fetcher = async () => { calls++; return new Response(sample); };
    // When
    const result = login(fetcher, AbortSignal.abort());
    // Then
    await expect(result).rejects.toMatchObject({ kind: "timeout" });
    expect(calls).toBe(0);
  });
  for (const phase of ["request", "body"] as const) {
    test(`returns timeout when login is cancelled during the ${phase}`, async () => {
      // Given: subscribe before action; Bun's test deadline bounds the signal wait.
      const started = Promise.withResolvers<void>();
      const controller = new AbortController();
      const releaseRequest = Promise.withResolvers<Response>();
      const releaseBody = Promise.withResolvers<void>();
      const fetcher: Fetcher = async () => {
        switch (phase) {
          case "request": started.resolve(); return await releaseRequest.promise;
          case "body": return new Response(new ReadableStream({ async pull(stream) {
            started.resolve(); await releaseBody.promise; stream.close();
          } }, { highWaterMark: 0 }));
          default: throw new Error(phase satisfies never);
        }
      };
      // When
      const result = login(fetcher, controller.signal);
      await started.promise;
      controller.abort(new Error("cancelled"));
      // Then
      try {
        await expect(result).rejects.toMatchObject({ kind: "timeout" });
      } finally {
        releaseRequest.resolve(new Response(sample));
        releaseBody.resolve();
      }
    }, 1000);
  }
}

for (const [remaining, fraction, severity] of [
  [100, 0, "ok"], [80, 0.2, "ok"], [20, 0.8, "warning"], [5, 0.95, "critical"], [0, 1, "exhausted"],
] as const) {
  test(`maps remaining ${remaining}% to used fraction ${fraction} and severity ${severity}`, async () => {
    // Given
    const fetcher = bodyFetcher({ farms: [{ farm: "A", five_hour: { remaining_percent: remaining }, weekly: { remaining_percent: remaining } }] });
    // When
    const result = await usage(fetcher);
    // Then
    expect(result.report.windows[0]).toMatchObject({ resolvedFraction: fraction, severity });
  });
}

for (const [label, fiveHour] of [
  ["missing", undefined], ["null", null], ["string", "37"], ["negative", -1],
  ["over 100", 100.1], ["object", {}], ["boolean", true],
] as const) {
  test(`reports a row that cannot be read as unread instead of hiding it: ${label}`, async () => {
    // Given
    const farm = { farm: "A", weekly: { remaining_percent: 37 }, ...(fiveHour === undefined ? {} : { five_hour: fiveHour }) };
    const fetcher = bodyFetcher({ farms: [farm, { farm: "B", five_hour: { remaining_percent: 50 }, weekly: { remaining_percent: 37 } }] });
    // When
    const result = await usage(fetcher);
    // Then
    expect(result.report.windows).toEqual([
      { id: "unread:1", unit: "unknown", severity: "unknown" },
      { id: "thefarmer:A:weekly", label: "A", windowSeconds: 604_800, unit: "percent", resolvedFraction: 0.63, severity: "ok" },
      { id: "thefarmer:B:5h", label: "B", windowSeconds: 18_000, unit: "percent", resolvedFraction: 0.5, severity: "ok" },
      { id: "thefarmer:B:weekly", label: "B", windowSeconds: 604_800, unit: "percent", resolvedFraction: 0.63, severity: "ok" },
    ]);
  });
}

test("treats JSON numeric overflow in remaining_percent as unread, never healthy", async () => {
  // Given: JSON.parse accepts 1e999 as Infinity; JSON.stringify changes Infinity to null.
  const fetcher: Fetcher = async () => new Response(
    '{"farms":[{"farm":"A","five_hour":{"remaining_percent":1e999},"weekly":{"remaining_percent":50}}]}');
  // When
  const result = await usage(fetcher);
  // Then
  expect(result.report.windows).toEqual([
    { id: "unread:1", unit: "unknown", severity: "unknown" },
    { id: "thefarmer:A:weekly", label: "A", windowSeconds: 604_800, unit: "percent", resolvedFraction: 0.5, severity: "ok" },
  ]);
});

test("shows the good farm and counts both limits of a farm without a name as unread", async () => {
  const good = { farm: "North", five_hour: baseRow.five_hour, weekly: baseRow.weekly };
  for (const broken of [null, { ...good, farm: "" }, { ...good, farm: " " }, { ...good, farm: 42 }, { ...good, farm: "Bad\ud800" }]) {
    const { report } = await usage(bodyFetcher({ farms: [broken, good] }));
    expect(report.windows.map((row) => row.id)).toEqual(["unread:1", "unread:2", "thefarmer:North:5h", "thefarmer:North:weekly"]);
  }
});

test("returns noData when the answer has no farms", async () => {
  // Given
  const fetcher = bodyFetcher({ farms: [] });
  // When
  const result = usage(fetcher);
  // Then
  await expect(result).rejects.toMatchObject({ kind: "noData" });
});

test("authenticates a trimmed key when valid usage has no farms", async () => {
  // Given
  const events: string[] = [];
  const fetcher = bodyFetcher({ farms: [] });
  // When
  const result = await loginTheFarmer("apiKey", { apiKey: `  ${KEY}  ` },
    { onEvent: event => { events.push(event.type); } }, new AbortController().signal, { fetcher });
  // Then
  expect(result).toEqual({ credential: { kind: "apiKey", secret: KEY } });
  expect(events).toEqual(["waiting"]);
});

test("rejects a blank key before HTTP on direct login", async () => {
  // Given
  let calls = 0;
  const fetcher: Fetcher = async () => { calls++; return new Response(sample); };
  // When
  const result = loginTheFarmer("apiKey", { apiKey: "   " }, authEvents, new AbortController().signal, { fetcher });
  // Then
  await expect(result).rejects.toMatchObject({ kind: "invalidRequest" });
  expect(calls).toBe(0);
});

for (const reset of [undefined, null, 42, "", "2027-01-04T00:00:00", "2027-02-30T00:00:00Z", "invalidZ"]) {
  test(`omits the weekly reset when next_reset_at is absent or invalid: ${String(reset)}`, async () => {
    // Given
    const fetcher = bodyFetcher({ farms: [{ farm: "A", five_hour: { remaining_percent: 50 },
      weekly: { remaining_percent: 37, next_reset_at: reset } }] });
    // When
    const result = await usage(fetcher);
    // Then
    expect(result.report.windows[1]).not.toHaveProperty("resetsAtMs");
  });
}

test("keeps the weekly reset when next_reset_at has an explicit timezone", async () => {
  // Given
  const fetcher = bodyFetcher({ farms: [{ farm: "A", five_hour: { remaining_percent: 50, best_seat_resets_at: "2026-12-28T14:00:00Z" },
    weekly: { remaining_percent: 37, next_reset_at: "2027-01-04T09:00:00+09:00" } }] });
  // When
  const result = await usage(fetcher);
  // Then
  expect(result.report.windows[0]).not.toHaveProperty("resetsAtMs");
  expect(result.report.windows[1]?.resetsAtMs).toBe(Date.parse("2027-01-04T00:00:00Z"));
});

test("encodes farm names in IDs, keeps them readable in labels and separates duplicate names", async () => {
  // Given: two farms share a name; a third looks like an encoded delimiter.
  const farms = [
    { farm: "A:B/C 100%", five_hour: { remaining_percent: 50 }, weekly: { remaining_percent: 50 } },
    { farm: "A:B/C 100%", five_hour: { remaining_percent: 60 }, weekly: { remaining_percent: 40 } },
    { farm: "A:B/C 100%:2", five_hour: { remaining_percent: 70 }, weekly: { remaining_percent: 30 } },
  ];
  const fetcher = bodyFetcher({ farms });
  // When
  const result = await usage(fetcher);
  // Then
  const ids = result.report.windows.map(row => row.id);
  expect(new Set(ids).size).toBe(6);
  expect(ids.slice(0, 2)).toEqual(["thefarmer:A%3AB%2FC%20100%25:5h", "thefarmer:A%3AB%2FC%20100%25:weekly"]);
  expect(ids.slice(2, 4)).toEqual(["thefarmer:A%3AB%2FC%20100%25:2:5h", "thefarmer:A%3AB%2FC%20100%25:2:weekly"]);
  expect(ids.slice(4, 6)).toEqual(["thefarmer:A%3AB%2FC%20100%25%3A2:5h", "thefarmer:A%3AB%2FC%20100%25%3A2:weekly"]);
  expect(result.report.windows.map(row => row.label)).toEqual([
    "A:B/C 100%", "A:B/C 100%", "A:B/C 100% (2)", "A:B/C 100% (2)",
    "A:B/C 100%:2", "A:B/C 100%:2",
  ]);
});

test("returns timeout without HTTP when usage has an expired deadline", async () => {
  // Given
  let calls = 0;
  const fetcher: Fetcher = async () => { calls++; return new Response(sample); };
  // When
  const result = thefarmerConnector.fetchUsage({ request: { ...request, deadlineAtMs: NOW }, fetcher, nowMs: NOW });
  // Then
  await expect(result).rejects.toMatchObject({ kind: "timeout" });
  expect(calls).toBe(0);
});

test("rejects another provider id before HTTP", async () => {
  // Given
  let calls = 0;
  const fetcher: Fetcher = async () => { calls++; return new Response(sample); };
  // When
  const result = thefarmerConnector.fetchUsage({ request: { ...request, providerId: "nekos" }, fetcher, nowMs: NOW });
  // Then
  await expect(result).rejects.toMatchObject({ kind: "invalidProvider" });
  expect(calls).toBe(0);
});

for (const credential of [undefined, { kind: "none" }, { kind: "bearer", secret: KEY }, { kind: "oauth", secret: KEY, oauth: { access: KEY } }] as const) {
  test(`rejects unusable credentials before HTTP when usage receives ${credential?.kind ?? "absent"}`, async () => {
    // Given
    const { credential: _credential, ...identity } = request;
    let calls = 0;
    const fetcher: Fetcher = async () => { calls++; return new Response(sample); };
    // When
    const result = thefarmerConnector.fetchUsage({ request: { ...identity, ...(credential === undefined ? {} : { credential }) }, fetcher, nowMs: NOW });
    // Then
    await expect(result).rejects.toMatchObject({ kind: "missingCredential" });
    expect(calls).toBe(0);
  });
}

for (const status of [200, 403]) {
  test(`uses the real HTTP boundary when a fixture server returns ${status}`, async () => {
    // Given: real loopback HTTP, ephemeral port, no global fetch replacement.
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(incoming) {
      expect(incoming.headers.get("x-api-key")).toBe(KEY);
      expect(incoming.headers.get("authorization")).toBeNull();
      return new Response(sample, { status });
    } });
    const fetcher: Fetcher = async (_url, init) => await fetch(server.url, init);
    try {
      // When
      const result = usage(fetcher);
      // Then
      if (status === 200) expect((await result).report.windows).toHaveLength(4);
      else await expect(result).rejects.toMatchObject({ kind: "permissionDenied" });
    } finally { await server.stop(true); }
  });
}
