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
  if (DELAY_SECONDS.test(value)) {
    return boundedRetryAfterMs(Number(value) * 1000);
  }
  const nowMs = Date.now();
  const retryAtMs = parseHttpDate(value, nowMs);
  if (retryAtMs === undefined) return undefined;
  return boundedRetryAfterMs(retryAtMs - nowMs);
}

const MAX_RETRY_AFTER_MS = Number.MAX_SAFE_INTEGER;
const DELAY_SECONDS = /^\d+(?:\.\d+)?$/;
const IMF_FIXDATE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const RFC850_DATE = /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const ASCTIME_DATE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?:(\d{2})| (\d)) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;
const MONTH_INDEX: ReadonlyMap<string, number> = new Map([
  ["Jan", 0],
  ["Feb", 1],
  ["Mar", 2],
  ["Apr", 3],
  ["May", 4],
  ["Jun", 5],
  ["Jul", 6],
  ["Aug", 7],
  ["Sep", 8],
  ["Oct", 9],
  ["Nov", 10],
  ["Dec", 11],
]);

type RawDateParts = {
  readonly year: number | undefined;
  readonly month: number | undefined;
  readonly day: number | undefined;
  readonly hour: number | undefined;
  readonly minute: number | undefined;
  readonly second: number | undefined;
};

function boundedRetryAfterMs(ms: number): number {
  if (!Number.isFinite(ms)) return MAX_RETRY_AFTER_MS;
  if (ms <= 0) return 0;
  return Math.min(Math.round(ms), MAX_RETRY_AFTER_MS);
}

function parseHttpDate(value: string, nowMs: number): number | undefined {
  const imf = IMF_FIXDATE.exec(value);
  if (imf !== null) {
    return utcMs({
      year: toInt(imf[3]),
      month: monthIndex(imf[2]),
      day: toInt(imf[1]),
      hour: toInt(imf[4]),
      minute: toInt(imf[5]),
      second: toInt(imf[6]),
    });
  }
  const rfc850 = RFC850_DATE.exec(value);
  if (rfc850 !== null) {
    const twoDigitYear = toInt(rfc850[3]);
    const month = monthIndex(rfc850[2]);
    if (twoDigitYear === undefined || month === undefined) return undefined;
    const currentYear = new Date(nowMs).getUTCFullYear();
    const year = Math.floor(currentYear / 100) * 100 + twoDigitYear;
    const parts = {
      year,
      month,
      day: toInt(rfc850[1]),
      hour: toInt(rfc850[4]),
      minute: toInt(rfc850[5]),
      second: toInt(rfc850[6]),
    };
    const candidate = utcMs(parts);
    if (candidate === undefined) return undefined;
    if (candidate > addUtcYears(nowMs, 50)) {
      return utcMs({ ...parts, year: year - 100 });
    }
    return candidate;
  }
  const asctime = ASCTIME_DATE.exec(value);
  if (asctime !== null) {
    return utcMs({
      year: toInt(asctime[7]),
      month: monthIndex(asctime[1]),
      day: toInt(asctime[2] ?? asctime[3]),
      hour: toInt(asctime[4]),
      minute: toInt(asctime[5]),
      second: toInt(asctime[6]),
    });
  }
  return undefined;
}

function utcMs(parts: RawDateParts): number | undefined {
  const { year, month, day, hour, minute, second } = parts;
  if (year === undefined || month === undefined || day === undefined || hour === undefined || minute === undefined || second === undefined) {
    return undefined;
  }
  if (year < 0 || year > 9999 || month < 0 || month > 11 || day < 1 || day > 31 || hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 60) {
    return undefined;
  }
  const base = new Date(0);
  base.setUTCFullYear(year, month, day);
  base.setUTCHours(hour, minute, 0, 0);
  if (base.getUTCFullYear() !== year || base.getUTCMonth() !== month || base.getUTCDate() !== day || base.getUTCHours() !== hour || base.getUTCMinutes() !== minute) {
    return undefined;
  }
  return base.getTime() + second * 1000;
}

function addUtcYears(ms: number, years: number): number {
  const current = new Date(ms);
  const shifted = new Date(0);
  shifted.setUTCFullYear(current.getUTCFullYear() + years, current.getUTCMonth(), current.getUTCDate());
  shifted.setUTCHours(current.getUTCHours(), current.getUTCMinutes(), current.getUTCSeconds(), current.getUTCMilliseconds());
  return shifted.getTime();
}

function toInt(value: string | undefined): number | undefined {
  return value === undefined ? undefined : Number(value);
}

function monthIndex(name: string | undefined): number | undefined {
  return name === undefined ? undefined : MONTH_INDEX.get(name);
}
