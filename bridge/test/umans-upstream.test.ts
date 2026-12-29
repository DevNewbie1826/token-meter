import { describe, expect, test } from "bun:test";
import { umansConnector } from "../src/providers/umans";
import { BridgeError } from "../src/protocol";
import { buildUsageRequest, mockFetcher } from "./helpers";

const PROVIDER_ID = "umans";
const USAGE_URL = "https://api.code.umans.ai/v1/usage";
const API_KEY = "sk-umans-unit-test";
const NOW_MS = 1787011200500;
const RESETS_AT = "2026-08-06T21:52:21.202174+00:00";

function usageRequest(overrides: Parameters<typeof buildUsageRequest>[0] = {}) {
  return buildUsageRequest({
    providerId: PROVIDER_ID,
    connectorId: PROVIDER_ID,
    credential: { kind: "apiKey", secret: API_KEY },
    ...overrides,
  });
}

function runFetch(fetcher: ReturnType<typeof mockFetcher>, request = usageRequest()) {
  return umansConnector.fetchUsage({ request, fetcher, nowMs: NOW_MS });
}

async function bridgeErrorFrom(action: () => Promise<unknown>): Promise<BridgeError> {
  try {
    await action();
  } catch (error) {
    if (error instanceof BridgeError) {
      return error;
    }
    throw new Error(`expected BridgeError, got ${String(error)}`);
  }
  throw new Error("expected BridgeError but the action succeeded");
}

type UpstreamUsageBody = {
  plan: { display_name: string };
  limits: {
    requests: { limit: number; hard_cap?: number; window_seconds: number };
    concurrency: { limit: number };
  };
  window?: { resets_at: string };
  usage: {
    requests_in_window: number;
    remaining_requests: number;
    weighted_in_window?: number;
    weighted_remaining_requests?: number;
    concurrent_sessions: number;
    priority?: { low: boolean };
  };
};

/** Upstream example payload from packages/ai/test/umans-usage.test.ts. */
function upstreamPayload(
  raw = 48,
  weighted: number | null = 96,
  cap = 200,
  hardCap: number | null = 400,
): UpstreamUsageBody {
  return {
    plan: { display_name: "Code Pro" },
    limits: {
      requests: {
        limit: cap,
        ...(hardCap === null ? {} : { hard_cap: hardCap }),
        window_seconds: 18000,
      },
      concurrency: { limit: 4 },
    },
    window: { resets_at: RESETS_AT },
    usage: {
      requests_in_window: raw,
      remaining_requests: Math.max(0, cap - raw),
      ...(weighted === null
        ? {}
        : {
            weighted_in_window: weighted,
            weighted_remaining_requests: Math.max(0, cap - weighted),
          }),
      concurrent_sessions: 1,
    },
  };
}

describe("umans upstream answers after the switch", () => {
  test("uses one raw request row when weighted counters are absent", async () => {
    const { window: _window, ...body } = upstreamPayload(48, null);
    const response = await runFetch(mockFetcher({ [`GET ${USAGE_URL}`]: { status: 200, body } }));
    expect(response.report.windows).toEqual([
      {
        id: "umans:requests",
        label: "Requests",
        windowSeconds: 18_000,
        unit: "requests",
        resolvedFraction: 0.24,
        severity: "ok",
        used: 48,
        limit: 200,
        remaining: 152,
      },
      {
        id: "umans:concurrency",
        label: "Concurrency",
        unit: "requests",
        resolvedFraction: 0.25,
        severity: "ok",
        used: 1,
        limit: 4,
      },
    ]);
  });

  test("shows exact ratios above 1 and wire severities for the second separate-cap answer", async () => {
    const response = await runFetch(
      mockFetcher({ [`GET ${USAGE_URL}`]: { status: 200, body: upstreamPayload(1000, 500, 200, 400) } }),
    );
    expect(response.report.windows).toEqual([
      {
        id: "umans:requests:soft",
        label: "Requests (soft cap)",
        windowSeconds: 18_000,
        unit: "requests",
        resolvedFraction: 2.5,
        severity: "exhausted",
        used: 500,
        limit: 200,
        remaining: 0,
      },
      {
        id: "umans:requests:hard",
        label: "Requests (burst ceiling)",
        windowSeconds: 18_000,
        unit: "requests",
        resolvedFraction: 2.5,
        severity: "exhausted",
        used: 1000,
        limit: 400,
      },
      {
        id: "umans:concurrency",
        label: "Concurrency",
        unit: "requests",
        resolvedFraction: 0.25,
        severity: "ok",
        used: 1,
        limit: 4,
      },
    ]);
  });

  test.each([
    [400, 200, "exhausted", 1, 0],
    [300, 100, "ok", 0.5, 100],
  ] as const)(
    "uses only the weighted cap without a burst ceiling (raw %s, weighted %s)",
    async (raw, weighted, severity, fraction, remaining) => {
      const response = await runFetch(
        mockFetcher({ [`GET ${USAGE_URL}`]: { status: 200, body: upstreamPayload(raw, weighted, 200, null) } }),
      );
      expect(response.report.windows).toEqual([
        {
          id: "umans:requests",
          label: "Requests",
          windowSeconds: 18_000,
          unit: "requests",
          resolvedFraction: fraction,
          severity,
          used: weighted,
          limit: 200,
          remaining,
        },
        {
          id: "umans:concurrency",
          label: "Concurrency",
          unit: "requests",
          resolvedFraction: 0.25,
          severity: "ok",
          used: 1,
          limit: 4,
        },
      ]);
    },
  );

  test("reads the priority.low answer's rows; the wire carries no provider notes", async () => {
    const fixture = upstreamPayload();
    const body = { ...fixture, usage: { ...fixture.usage, priority: { low: true } } };
    const response = await runFetch(mockFetcher({ [`GET ${USAGE_URL}`]: { status: 200, body } }));
    expect(response.report.windows.map((window) => window.id)).toEqual([
      "umans:requests:soft",
      "umans:requests:hard",
      "umans:concurrency",
    ]);
    expect(response.report).not.toHaveProperty("notes");
    expect(JSON.stringify(response)).not.toContain("deprioritized");
  });

  test("maps 403 to permissionDenied without leaking the key", async () => {
    const fetcher = mockFetcher({
      [`GET ${USAGE_URL}`]: { status: 403, body: { message: "forbidden" } },
    });
    const error = await bridgeErrorFrom(() => runFetch(fetcher));
    expect(error.kind).toBe("permissionDenied");
    expect(error.message).not.toContain(API_KEY);
  });

  test("maps a transient HTTP 500 to upstreamError", async () => {
    const fetcher = mockFetcher({ [`GET ${USAGE_URL}`]: { status: 500, body: {} } });
    expect((await bridgeErrorFrom(() => runFetch(fetcher))).kind).toBe("upstreamError");
  });

  test("refuses an OAuth login without any request", async () => {
    const fetcher = mockFetcher([]);
    const error = await bridgeErrorFrom(() =>
      runFetch(
        fetcher,
        usageRequest({ credential: { kind: "oauth", secret: API_KEY, oauth: { access: API_KEY } } }),
      ),
    );
    expect(error.kind).toBe("authRequired");
    expect(error.message).not.toContain(API_KEY);
    expect(fetcher.calls).toHaveLength(0);
  });

  test("ends at the request deadline even though the reader swallows fetch errors", async () => {
    const fetcher = (_url: string, init: RequestInit): Promise<Response> =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    const error = await bridgeErrorFrom(() =>
      umansConnector.fetchUsage({
        request: usageRequest({ deadlineAtMs: NOW_MS + 20 }),
        fetcher,
        nowMs: NOW_MS,
      }),
    );
    expect(error.kind).toBe("timeout");
    expect(error.message).not.toContain(API_KEY);
  });

  test("maps a network failure to transport without the error text", async () => {
    const fetcher = async (): Promise<Response> => {
      throw new TypeError(`connection refused for ${API_KEY} at https://private.example/usage`);
    };
    const error = await bridgeErrorFrom(() =>
      umansConnector.fetchUsage({ request: usageRequest(), fetcher, nowMs: NOW_MS }),
    );
    expect(error.kind).toBe("transport");
    expect(error.message).toBe("network failure contacting Umans usage");
  });

  test("maps a non-object JSON body to malformedPayload", async () => {
    const fetcher = mockFetcher({ [`GET ${USAGE_URL}`]: { status: 200, body: [1, 2] } });
    expect((await bridgeErrorFrom(() => runFetch(fetcher))).kind).toBe("malformedPayload");
  });
});
