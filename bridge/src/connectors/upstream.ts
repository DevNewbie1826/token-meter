/**
 * The one connection between the unchanged upstream quota readers and our
 * protocol. A reader answers null for nearly every failure, so the reason is
 * taken from the HTTP calls it made.
 */
import { resolveUsedFraction } from "#upstream/usage";
import type { UpstreamCredential, UpstreamLimit, UpstreamReader } from "#upstream/usage";
import type { Fetcher } from "../dispatch";
import { BridgeError, PROTOCOL_VERSION, credentialSecrets, fractionsConsistent, severityForFraction } from "../protocol";
import type {
  BridgeCredential,
  BridgeRequest,
  BridgeSuccessResponse,
  ReportSourceKind,
  UsageWindow,
} from "../protocol";
import { networkError, statusError } from "./provider-http";

export async function fetchUpstreamUsage(input: {
  readonly reader: UpstreamReader;
  readonly request: BridgeRequest;
  readonly fetcher: Fetcher;
  readonly nowMs: number;
  readonly connectorVersion: string;
  readonly sourceKind: ReportSourceKind;
  /** Named in error messages, for example "Synthetic quotas". */
  readonly endpointLabel: string;
  /** Fields the reader needs beyond the token, such as an account id. */
  readonly credentialFields?: Partial<UpstreamCredential>;
  readonly baseUrl?: string;
  /**
   * For a reader that makes several calls: which addresses the limits depend
   * on. When one of them fails and other limits came, the app is told that
   * limits are missing. A name or a plan is not among them. Without it every
   * failed call counts.
   */
  readonly carriesLimits?: (url: string) => boolean;
}): Promise<BridgeSuccessResponse> {
  const { reader, request, endpointLabel } = input;
  if (request.providerId !== reader.id) {
    throw new BridgeError("invalidProvider", `unsupported provider: ${request.providerId}`);
  }
  const { credential } = request;
  if (credential === undefined || credential.kind === "none") {
    throw new BridgeError("missingCredential", `${endpointLabel} requires a credential`);
  }

  const signal = AbortSignal.timeout(Math.max(1, request.deadlineAtMs - input.nowMs));
  const secrets = credentialSecrets(credential);
  // Last failure of each address; a later good answer from it clears it.
  const failures = new Map<string, BridgeError>();
  const { carriesLimits = () => true } = input;
  let calls = 0;
  const fetch = async (target: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = target instanceof Request ? target.url : String(target);
    calls += 1;
    failures.delete(url);
    let response: Response;
    try {
      response = await input.fetcher(url, { ...init, signal: init.signal ?? signal });
    } catch (error) {
      failures.set(url, networkError(error, endpointLabel, secrets));
      throw error;
    }
    if (!response.ok) {
      failures.set(url, statusError(response, endpointLabel));
    } else if (input.carriesLimits?.(url)) {
      // The reader would drop the limits of an unreadable answer without a word.
      await response.clone().json().catch((error: unknown) => {
        failures.set(url, error instanceof SyntaxError
          ? new BridgeError("malformedPayload", `${endpointLabel} returned a non-JSON body`)
          : networkError(error, endpointLabel, secrets));
      });
    }
    return response;
  };

  // A reader throws only for a refused login or an answer it cannot read. Both
  // are named below, without its text: that may quote the server's answer.
  const report = await reader
    .fetchUsage(
      {
        provider: request.providerId,
        credential: { ...upstreamCredential(credential), ...input.credentialFields },
        ...(input.baseUrl === undefined ? {} : { baseUrl: input.baseUrl }),
        signal,
      },
      { fetch },
    )
    .catch(() => null);

  const lost = [...failures].filter(([url]) => carriesLimits(url)).map(([, error]) => error);
  if (report === null || report.limits.length === 0) {
    const failure = lost.at(-1) ?? [...failures.values()].at(-1);
    if (failure !== undefined) throw failure;
  }
  if (report === null) {
    if (signal.aborted) throw new BridgeError("timeout", `${endpointLabel} request timed out`);
    if (calls === 0) throw new BridgeError("authRequired", `${endpointLabel} cannot use the stored login`);
    throw new BridgeError("malformedPayload", `${endpointLabel} returned an answer that cannot be read`);
  }
  if (report.limits.length === 0) {
    throw new BridgeError("noData", `${endpointLabel} contained no usage limits`);
  }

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

function upstreamCredential(credential: Exclude<BridgeCredential, { kind: "none" }>): UpstreamCredential {
  if (credential.kind !== "oauth") return { type: "api_key", apiKey: credential.secret };
  const { access, expiresAtMs } = credential.oauth;
  return { type: "oauth", accessToken: access, ...(expiresAtMs === undefined ? {} : { expiresAt: expiresAtMs }) };
}

/**
 * Stands for the limits of a failed call. It has no amount, so the app counts
 * it as a limit that could not be read.
 */
function lostWindow(_error: BridgeError, index: number): UsageWindow {
  return { id: `unread:${index + 1}`, unit: "unknown", severity: "unknown" };
}

/**
 * One upstream limit as a row. The app refuses a row whose amounts contradict
 * its fraction, and upstream caps the fraction at 1 or takes it from a more
 * exact field, so amounts that disagree are left out. Impossible values pass
 * unchanged: the app counts such a row as one that could not be read.
 */
function usageWindow({ id, label, window, amount }: UpstreamLimit): UsageWindow {
  const { used, limit, remaining, unit } = amount;
  const ratio = used !== undefined && limit !== undefined && limit > 0 ? used / limit : undefined;
  const stated = resolveUsedFraction({ id, label, amount });
  const fraction = ratio !== undefined && ratio > 1 && stated === 1 ? ratio : stated;
  const usedFits = ratio === undefined || fraction === undefined || fractionsConsistent(fraction, ratio, 1);
  const remainingFits = remaining === undefined || limit === undefined || limit <= 0 || fraction === undefined
    || fractionsConsistent(Math.max(0, 1 - fraction), remaining, limit);
  const resetsAt = window?.resetLabel === undefined ? window?.resetsAt : undefined;
  return {
    id,
    label,
    unit: unit === "kwh" ? "unknown" : unit,
    severity: severityForFraction(fraction),
    ...(fraction === undefined ? {} : { resolvedFraction: fraction }),
    ...(used === undefined || !usedFits ? {} : { used }),
    ...(limit === undefined ? {} : { limit }),
    ...(remaining === undefined || !remainingFits ? {} : { remaining }),
    ...(resetsAt === undefined ? {} : { resetsAtMs: Math.round(resetsAt) }),
  };
}
