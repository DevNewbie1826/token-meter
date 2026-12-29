import { BridgeError } from "../protocol-core";
import type { BridgeErrorKind } from "../protocol-core";

/** Largest provider answer body read; a richly detailed usage answer still fits. */
export const MAX_ANSWER_BYTES = 8 * 1024 * 1024;

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

export type ProviderHttpCall = {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  redirect?: "manual" | "error";
};

export async function callProviderHttp(input: {
  call: ProviderHttpCall;
  fetcher: Fetcher;
  signal: AbortSignal;
  endpointLabel: string;
  acceptedStatuses?: readonly number[];
  statusMap?: Partial<Record<number, BridgeErrorKind>>;
}): Promise<{ status: number; headers: Headers; json: () => Promise<unknown> }> {
  let response: Response;
  try {
    response = await input.fetcher(input.call.url, {
      ...(input.call.method === undefined ? {} : { method: input.call.method }),
      ...(input.call.headers === undefined ? {} : { headers: input.call.headers }),
      ...(input.call.body === undefined ? {} : { body: input.call.body }),
      // A login never travels to another host by a redirect.
      redirect: input.call.redirect ?? "manual",
      signal: input.signal,
    });
  } catch (error) {
    // Without the text of the error, which may quote the address.
    if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
      throw new BridgeError("timeout", `${input.endpointLabel} request timed out`);
    }
    throw new BridgeError("transport", `network failure contacting ${input.endpointLabel}`);
  }

  if (!response.ok && !input.acceptedStatuses?.includes(response.status)) {
    throw statusError(response, input.endpointLabel, input.statusMap?.[response.status]);
  }

  return {
    status: response.status,
    headers: response.headers,
    json: async (): Promise<unknown> => {
      try {
        return JSON.parse(await readAnswerText(response.body, input.endpointLabel));
      } catch (error) {
        if (error instanceof BridgeError) {
          throw error;
        }
        if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
          throw new BridgeError("timeout", `${input.endpointLabel} request timed out`);
        }
        throw new BridgeError("malformedPayload", `${input.endpointLabel} returned a non-JSON body`);
      }
    },
  };
}

/**
 * Reads an answer body, refusing one above the bridge's frame limit so a
 * service cannot make the helper hold an unbounded answer.
 */
export async function readAnswerText(body: ReadableStream<Uint8Array> | null, endpointLabel: string): Promise<string> {
  if (body === null) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_ANSWER_BYTES) {
        throw new BridgeError("malformedPayload", `${endpointLabel} returned an answer that is too large`);
      }
      chunks.push(value);
    }
  } catch (error) {
    void reader.cancel().catch(() => undefined);
    throw error;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/** Why a call failed, without the text of the error, which may quote the address. */
export function failureText(error: unknown): string {
  const name = error instanceof Error ? error.name : "";
  if (name === "AbortError" || name === "TimeoutError") return "the request timed out";
  return name === "SyntaxError" ? "the answer is not JSON" : "network failure";
}

/** The error for an answer with a refusing HTTP status. */
export function statusError(
  response: Response,
  endpointLabel: string,
  kind: BridgeErrorKind = defaultStatusKind(response.status),
): BridgeError {
  const retryAfterMs = kind === "rateLimited" ? retryAfterMsFrom(response.headers) : undefined;
  return new BridgeError(kind, `${endpointLabel} returned HTTP ${response.status}`, { retryAfterMs });
}

function defaultStatusKind(status: number): BridgeErrorKind {
  if (status === 401) return "authRequired";
  if (status === 403) return "permissionDenied";
  if (status === 429) return "rateLimited";
  if (status >= 500 && status <= 599) return "upstreamError";
  return "upstreamError";
}

export function retryAfterMsFrom(headers: { get(name: string): string | null }): number | undefined {
  const raw = headers.get("retry-after");
  if (raw === null) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return seconds >= 0 ? Math.round(seconds * 1000) : undefined;
  // toUTCString writes the one date form RFC 9110 lets senders use. Date.parse
  // alone also accepts "1, 2" and turns 31 Feb into March.
  const retryAtMs = Date.parse(raw);
  if (Number.isNaN(retryAtMs) || new Date(retryAtMs).toUTCString() !== raw) return undefined;
  return Math.max(0, retryAtMs - Date.now());
}
