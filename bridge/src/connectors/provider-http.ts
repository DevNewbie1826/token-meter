import { BridgeError, redactSecrets } from "../protocol-core";
import type { BridgeErrorKind } from "../protocol-core";

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

export type ProviderHttpCall = {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  redirect?: NonNullable<RequestInit["redirect"]>;
};

export async function callProviderHttp(input: {
  call: ProviderHttpCall;
  fetcher: Fetcher;
  signal: AbortSignal;
  endpointLabel: string;
  acceptedStatuses?: readonly number[];
  statusMap?: Partial<Record<number, BridgeErrorKind>>;
  extraSecrets?: readonly string[];
}): Promise<{ status: number; headers: Headers; json: () => Promise<unknown> }> {
  let response: Response;
  try {
    response = await input.fetcher(input.call.url, {
      ...(input.call.method === undefined ? {} : { method: input.call.method }),
      ...(input.call.headers === undefined ? {} : { headers: input.call.headers }),
      ...(input.call.body === undefined ? {} : { body: input.call.body }),
      ...(input.call.redirect === undefined ? {} : { redirect: input.call.redirect }),
      signal: input.signal,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const safe = redactSecrets(message, input.extraSecrets ?? []);
    if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
      throw new BridgeError("timeout", `${input.endpointLabel} request timed out${safe ? `: ${safe}` : ""}`);
    }
    throw new BridgeError("transport", `network failure contacting ${input.endpointLabel}${safe ? `: ${safe}` : ""}`);
  }

  if (!response.ok && !input.acceptedStatuses?.includes(response.status)) {
    const kind = input.statusMap?.[response.status] ?? defaultStatusKind(response.status);
    const retryAfterMs = kind === "rateLimited" ? retryAfterMsFrom(response) : undefined;
    throw new BridgeError(kind, `${input.endpointLabel} returned HTTP ${response.status}`, { retryAfterMs });
  }

  return {
    status: response.status,
    headers: response.headers,
    json: async (): Promise<unknown> => {
      try {
        return await response.json();
      } catch (error) {
        if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
          throw new BridgeError("timeout", `${input.endpointLabel} request timed out`);
        }
        throw new BridgeError("malformedPayload", `${input.endpointLabel} returned a non-JSON body`);
      }
    },
  };
}

function defaultStatusKind(status: number): BridgeErrorKind {
  if (status === 401) return "authRequired";
  if (status === 403) return "permissionDenied";
  if (status === 429) return "rateLimited";
  if (status >= 500 && status <= 599) return "upstreamError";
  return "upstreamError";
}

function retryAfterMsFrom(response: Response): number | undefined {
  const raw = response.headers.get("retry-after");
  if (raw === null) return undefined;
  const value = raw.trim();
  if (/^\d+(?:\.\d+)?$/.test(value)) return boundedWait(Number(value) * 1000);
  const nowMs = Date.now();
  const retryAtMs = parseHttpDate(value, nowMs);
  return retryAtMs === undefined ? undefined : boundedWait(retryAtMs - nowMs);
}
const MAX_RETRY_AFTER_MS = Number.MAX_SAFE_INTEGER;
const IMF_FIXDATE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;
const RFC850_DATE = /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}:\d{2}:\d{2}) GMT$/;
const ASCTIME_DATE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?:(\d{2})| (\d)) (\d{2}:\d{2}:\d{2}) (\d{4})$/;
const boundedWait = (ms: number): number => Math.max(0, Math.min(Math.round(ms), MAX_RETRY_AFTER_MS));
function checkedUtcMs(expected: string): number | undefined {
  const ms = Date.parse(expected);
  return new Date(ms).toUTCString().slice(5) === expected ? ms : undefined;
}
function parseHttpDate(value: string, nowMs: number): number | undefined {
  if (IMF_FIXDATE.test(value)) return checkedUtcMs(value.slice(5));
  const asctime = ASCTIME_DATE.exec(value);
  if (asctime !== null) return checkedUtcMs(`${String(asctime[2] ?? asctime[3]).padStart(2, "0")} ${asctime[1]} ${asctime[5]} ${asctime[4]} GMT`);
  const rfc850 = RFC850_DATE.exec(value);
  if (rfc850 === null) return undefined;
  const year = Math.floor(new Date(nowMs).getUTCFullYear() / 100) * 100 + Number(rfc850[3]);
  const expected = `${rfc850[1]} ${rfc850[2]} ${year} ${rfc850[4]} GMT`;
  if (Date.parse(expected) > new Date(nowMs).setUTCFullYear(new Date(nowMs).getUTCFullYear() + 50)) {
    return checkedUtcMs(`${rfc850[1]} ${rfc850[2]} ${year - 100} ${rfc850[4]} GMT`);
  }
  return checkedUtcMs(expected);
}
