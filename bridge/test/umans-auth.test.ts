import { describe, expect, test } from "bun:test";
import { loginUmans, umansAuth } from "../src/providers/umans";
import { BridgeError } from "../src/protocol";
import type { AuthEvent } from "../src/dispatch";
import { buildLoginRequest, mockFetcher } from "./helpers";

const PROVIDER_ID = "umans";
const VALIDATION_URL = "https://api.code.umans.ai/v1/messages";
const AUTH_URL = "https://app.umans.ai/billing";
const API_KEY = "sk-umans-unit-test";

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

describe("umansAuth", () => {
  test("validates the key with OMP's exact Anthropic-compatible messages probe before returning the credential", async () => {
    const fetcher = mockFetcher({
      [`POST ${VALIDATION_URL}`]: { status: 200, body: { id: "msg_unit", type: "message", content: [] } },
    });
    const events: AuthEvent[] = [];
    const login = buildLoginRequest({
      providerId: PROVIDER_ID,
      inputs: { apiKey: `  ${API_KEY}  ` },
    });
    const result = await loginUmans(
      login.method,
      login.inputs ?? {},
      { onEvent: (event) => events.push(event) },
      new AbortController().signal,
      { fetcher },
    );

    expect(fetcher.calls).toHaveLength(1);
    const call = fetcher.calls[0];
    if (call === undefined) {
      throw new Error("expected a validation request");
    }
    expect(call.method).toBe("POST");
    expect(call.url).toBe(VALIDATION_URL);
    const headers = new Headers(call.init.headers);
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("anthropic-version")).toBe("2023-06-01");
    expect(headers.get("x-api-key")).toBe(API_KEY);
    expect(headers.get("authorization")).toBeNull();
    expect(JSON.parse(String(call.init.body))).toEqual({
      model: "umans-coder",
      messages: [{ role: "user", content: "ping" }],
      max_tokens: 1,
    });
    expect(call.init.signal).toBeInstanceOf(AbortSignal);

    expect(events).toEqual([
      { type: "openUrl", url: AUTH_URL },
      { type: "pasteHint", detail: "Umans 대시보드의 API Keys에서 API 키를 만들거나 복사해 입력해 주세요." },
      { type: "waiting", detail: "API 키를 확인하는 중…", step: "apiKeyValidation" },
    ]);
    expect(result).toEqual({ credential: { kind: "apiKey", secret: API_KEY } });
    expect(result.accountLabel).toBeUndefined();
    expect(umansAuth.methods).toEqual(["apiKey"]);
  });

  test("rejects an invalid key with authRequired and never returns a credential", async () => {
    const fetcher = mockFetcher({
      [`POST ${VALIDATION_URL}`]: { status: 401, body: { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } } },
    });
    const error = await bridgeErrorFrom(() =>
      loginUmans(
        "apiKey",
        { apiKey: API_KEY },
        { onEvent: () => {} },
        new AbortController().signal,
        { fetcher },
      ),
    );
    expect(error.kind).toBe("authRequired");
    expect(error.message).not.toContain(API_KEY);
    expect(fetcher.calls).toHaveLength(1);
  });

  test("rejects a refusal inside HTTP 200 and never returns a credential", async () => {
    const fetcher = mockFetcher({
      [`POST ${VALIDATION_URL}`]: {
        status: 200,
        body: { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } },
      },
    });
    const error = await bridgeErrorFrom(() =>
      loginUmans(
        "apiKey",
        { apiKey: API_KEY },
        { onEvent: () => {} },
        new AbortController().signal,
        { fetcher },
      ),
    );
    expect(error.kind).toBe("authRequired");
    expect(error.message).not.toContain(API_KEY);
    expect(fetcher.calls).toHaveLength(1);
  });

  test("rejects an empty key before any network call and maps abort to timeout", async () => {
    const events: AuthEvent[] = [];
    const fetcher = mockFetcher([]);
    expect(
      (
        await bridgeErrorFrom(() =>
          loginUmans("apiKey", { apiKey: "  " }, { onEvent: (event) => events.push(event) }, new AbortController().signal, { fetcher }),
        )
      ).kind,
    ).toBe("invalidRequest");
    expect(events[0]).toEqual({ type: "openUrl", url: AUTH_URL });
    expect(fetcher.calls).toHaveLength(0);

    const controller = new AbortController();
    controller.abort();
    const cancelled = await bridgeErrorFrom(() =>
      loginUmans("apiKey", { apiKey: API_KEY }, { onEvent: () => {} }, controller.signal, { fetcher }),
    );
    expect(cancelled.kind).toBe("timeout");
    expect(cancelled.message.toLowerCase()).toContain("cancelled");
    expect(cancelled.message).not.toContain(API_KEY);
    expect(fetcher.calls).toHaveLength(0);
  });
});
