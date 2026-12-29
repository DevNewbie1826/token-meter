/**
 * A changed answer format is an error again: an empty object or an object of
 * foreign fields only is malformedPayload, while a known shape without a limit
 * stays noData. Each listed provider is asked through its real connector.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lookupConnector } from "../src/dispatch";
import "../src/providers";
import { BridgeError } from "../src/protocol";
import type { BridgeCredential } from "../src/protocol";
import { buildUsageRequest } from "./helpers";

const NOW_MS = 1787011200500;
const scratch = mkdtempSync(join(tmpdir(), "token-meter-changed-format-"));
afterAll(() => { rmSync(scratch, { recursive: true, force: true }); });

const apiKey = (secret: string): BridgeCredential => ({ kind: "apiKey", secret });
const oauth = (access: string, identity: Record<string, string> = {}): BridgeCredential => ({
  kind: "oauth",
  secret: access,
  oauth: {
    access,
    expiresAtMs: NOW_MS + 3_600_000,
    ...(Object.keys(identity).length === 0 ? {} : { identity }),
  },
});

type ProviderCase = {
  readonly id: string;
  readonly credential: BridgeCredential;
  /** A shape the upstream copy reads, with no usable limit in it. */
  readonly knownWithoutLimit: unknown;
};

const PROVIDERS: readonly ProviderCase[] = [
  {
    id: "alibaba-token-plan",
    credential: apiKey(JSON.stringify({ token: "sk-invented", cookie: "session_id=invented" })),
    knownWithoutLimit: { successResponse: true, data: { DataV2: { data: {} } } },
  },
  {
    id: "anthropic",
    credential: oauth("invented"),
    knownWithoutLimit: { five_hour: { resets_at: "2026-08-19T18:00:00.000Z" }, seven_day: null, limits: [] },
  },
  {
    id: "cursor",
    credential: apiKey("invented"),
    knownWithoutLimit: { requests: { used: null } },
  },
  {
    id: "github-copilot",
    credential: apiKey("invented"),
    knownWithoutLimit: { copilot_plan: "pro", quota_snapshots: {} },
  },
  {
    id: "kimi-code",
    credential: apiKey("invented"),
    knownWithoutLimit: { usage: {}, limits: [] },
  },
  {
    id: "minimax-code",
    credential: apiKey("invented"),
    knownWithoutLimit: { model_remains: [], base_resp: { status_code: 0, status_msg: "success" } },
  },
  {
    id: "openai-codex",
    credential: oauth("invented"),
    knownWithoutLimit: { plan_type: "pro", rate_limit: null },
  },
  {
    id: "opencode-go",
    credential: apiKey("invented"),
    knownWithoutLimit: { usage: {} },
  },
  {
    id: "synthetic",
    credential: apiKey("invented"),
    knownWithoutLimit: { planWeeklyLimit: {} },
  },
  {
    id: "thefarmer",
    credential: apiKey("invented"),
    knownWithoutLimit: { farms: [] },
  },
  {
    id: "umans",
    credential: apiKey("invented"),
    knownWithoutLimit: { limits: {}, usage: { tokens_in: 1 } },
  },
  {
    id: "xai-oauth",
    credential: oauth("invented", { email: "user@example.invalid" }),
    knownWithoutLimit: { config: {} },
  },
  {
    id: "zai",
    credential: apiKey("invented"),
    knownWithoutLimit: { success: true, data: { limits: [{ type: "CREDIT_LIMIT" }] } },
  },
];

const FOREIGN = { unrelated: 1, other: { x: 2 } };

async function kindOf(provider: ProviderCase, answer: unknown): Promise<string> {
  const connector = lookupConnector(provider.id);
  if (connector === undefined) throw new Error(`no connector for ${provider.id}`);
  const fetcher = async (): Promise<Response> => Response.json(answer);
  const result = await connector.fetchUsage({
    request: buildUsageRequest({
      providerId: provider.id,
      connectorId: provider.id,
      credential: provider.credential,
      requestedAtMs: NOW_MS - 500,
      deadlineAtMs: NOW_MS + 5_000,
    }),
    fetcher,
    nowMs: NOW_MS,
    // OpenCode Go keeps its installation id beside the test.
    installationIdPath: join(scratch, "opencode-install-id"),
  } as Parameters<typeof connector.fetchUsage>[0]);
  return result.report.windows.length === 0 ? "emptyReport" : "report";
}

describe(`changed answer format across ${PROVIDERS.length} providers`, () => {
  for (const provider of PROVIDERS) {
    test.each([
      ["empty object", {}, "malformedPayload"],
      ["foreign fields only", FOREIGN, "malformedPayload"],
      ["known shape without a limit", provider.knownWithoutLimit, "noData"],
    ] as const)(`${provider.id}: %s -> %s`, async (_name, answer, expected) => {
      const outcome = await kindOf(provider, answer).catch((error: unknown) => {
        if (!(error instanceof BridgeError)) throw error;
        return error.kind;
      });
      expect(outcome).toBe(expected);
    });
  }
});
