import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRecord } from "../src/protocol-core";
import { buildLoginRequest, buildUsageRequest, expectLoopbackClosed, waitForCount } from "./helpers";

const bridge = join(import.meta.dir, "..");
const cli = join(bridge, "src/cli.ts");
const scratch = mkdtempSync(join(tmpdir(), "token-meter-helper-signals-"));
const preload = join(scratch, "preload.ts");
writeFileSync(preload, `import { appendFileSync } from "node:fs";
const log = process.env["HELPER_SIGNALS_CALL_LOG"];
globalThis.fetch = Object.assign(async (url, init) => {
  const target = String(url instanceof Request ? url.url : url);
  if (log !== undefined) appendFileSync(log, target + "\\n");
  if (target.includes("/oauth/token")) return Response.json({ access_token: "invented-access-token", refresh_token: "invented-refresh-token", expires_in: 3600 });
  process.stderr.write("unanswered\\n");
  return await new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true }));
}, { preconnect: () => undefined });
`);

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

type LineStream = {
  nextLine(): Promise<string | undefined>;
  close(): Promise<void>;
};

function lines(stream: ReadableStream<Uint8Array>): LineStream {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  return {
    async nextLine() {
      while (!buffered.includes("\n")) {
        const chunk = await reader.read();
        if (chunk.value !== undefined) buffered += decoder.decode(chunk.value, { stream: true });
        if (chunk.done) return buffered === "" ? undefined : buffered;
      }
      const newline = buffered.indexOf("\n");
      const line = buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      return line;
    },
    close: () => reader.cancel(),
  };
}

function spawnHelper(args: readonly string[], callLog: string) {
  return Bun.spawn([process.execPath, "--preload", preload, cli, ...args], {
    stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { ...process.env, HELPER_SIGNALS_CALL_LOG: callLog },
  });
}

function callsIn(callLog: string): readonly string[] {
  return readFileSync(callLog, "utf8").split("\n").filter(line => line !== "");
}

function loginLine(deadlineMs: number): string {
  const now = Date.now();
  return `${JSON.stringify(buildLoginRequest({ providerId: "anthropic", method: "browser", requestedAtMs: now, deadlineAtMs: now + deadlineMs, inputs: {} }))}\n`;
}

async function readLoginStart(stderr: LineStream): Promise<string> {
  let redirectUri = "", promptSeen = false;
  while (redirectUri === "" || !promptSeen) {
    const line = await stderr.nextLine();
    if (line === undefined) throw new Error("login helper stderr ended before openUrl and prompt");
    if (!line.startsWith("{")) continue;
    const event: unknown = JSON.parse(line);
    if (!isRecord(event)) continue;
    if (event["type"] === "openUrl" && typeof event["url"] === "string") redirectUri = new URL(event["url"]).searchParams.get("redirect_uri") ?? "";
    if (event["type"] === "prompt") promptSeen = true;
  }
  return redirectUri;
}

describe("helper lifecycle on closed app pipes and ended login input", () => {
  test("a usage helper ends with 141 when the app closes every pipe", async () => {
    const callLog = join(scratch, `usage-${crypto.randomUUID()}.log`);
    writeFileSync(callLog, "");
    const now = Date.now();
    const helper = spawnHelper(["usage", "--stdin"], callLog);
    helper.stdin.write(`${JSON.stringify(buildUsageRequest({
      providerId: "anthropic",
      connectorId: "anthropic",
      requestedAtMs: now,
      deadlineAtMs: now + 6_500,
      credential: {
        kind: "oauth", secret: "test-access",
        oauth: {
          access: "test-access", refresh: "test-refresh", expiresAtMs: 1,
          refreshEndpoint: "https://api.anthropic.com/v1/oauth/token", clientId: "test-client",
          identity: { projectId: "test-project", accountId: "test-account" },
        },
      },
    }))}\n`);
    helper.stdin.end();
    const stdout = lines(helper.stdout);
    const stderr = lines(helper.stderr);

    expect(await stderr.nextLine()).toBe("unanswered");
    const notice: unknown = JSON.parse((await stdout.nextLine()) ?? "{}");
    expect(notice).toMatchObject({ status: "rotated", refreshedCredential: { kind: "oauth", oauth: { refresh: "invented-refresh-token" } } });
    const callsBeforeClose = callsIn(callLog);
    expect(callsBeforeClose[0]).toBe("https://api.anthropic.com/v1/oauth/token");

    const closedAt = performance.now();
    await stdout.close();
    await stderr.close();
    const code = await helper.exited;
    expect(performance.now() - closedAt).toBeLessThan(2_000);
    expect(code).toBe(141);
    expect(callsIn(callLog)).toEqual(callsBeforeClose);
  });

  test("a login whose stdin ends stops at once without calling the token endpoint", async () => {
    const callLog = join(scratch, `login-stdin-${crypto.randomUUID()}.log`);
    writeFileSync(callLog, "");
    const helper = spawnHelper(["login", "--stdin"], callLog);
    helper.stdin.write(loginLine(3_000));
    const stdout = lines(helper.stdout);
    const stderr = lines(helper.stderr);
    const redirectUri = await readLoginStart(stderr);

    const closedAt = performance.now();
    helper.stdin.end();
    const code = await helper.exited;
    expect(performance.now() - closedAt).toBeLessThan(1_500);
    const envelope: unknown = JSON.parse((await stdout.nextLine()) ?? "{}");
    await stdout.close();
    await stderr.close();

    expect(code).toBe(1);
    expect(envelope).toMatchObject({ status: "error", providerId: "anthropic", error: { kind: "transport", message: "login input ended before a prompt response was received" } });
    expect(callsIn(callLog)).toEqual([]);
    await expectLoopbackClosed(redirectUri);
  });

  test("a login helper ends with 141 when the app closes every pipe", async () => {
    const callLog = join(scratch, `login-pipes-${crypto.randomUUID()}.log`);
    writeFileSync(callLog, "");
    const helper = spawnHelper(["login", "--stdin"], callLog);
    helper.stdin.write(loginLine(3_000));
    const stdout = lines(helper.stdout);
    const stderr = lines(helper.stderr);
    const redirectUri = await readLoginStart(stderr);

    const closedAt = performance.now();
    await stdout.close();
    await stderr.close();
    helper.stdin.end();
    const code = await helper.exited;
    expect(performance.now() - closedAt).toBeLessThan(1_500);
    expect(code).toBe(141);
    expect(callsIn(callLog)).toEqual([]);
    await expectLoopbackClosed(redirectUri);
  });
});

describe("waitForCount exact ready signals", () => {
  test("subscribes before the producer can synchronously publish readiness", async () => {
    const ready = new EventTarget();
    const added = spyOn(ready, "addEventListener");
    const removed = spyOn(ready, "removeEventListener");
    let count = 0;
    const waiting = waitForCount(() => count, 1, ready);
    try {
      expect(added).toHaveBeenCalledTimes(1);
      expect(added.mock.calls[0]?.[0]).toBe("ready");
    } finally {
      count = 1;
      ready.dispatchEvent(new Event("ready"));
      await waiting;
    }
    expect(removed).toHaveBeenCalledTimes(1);
  });

  test.each([0, 1, 2])("accepts an already-reached count %i without another notification", async (count) => {
    const ready = new EventTarget();
    const removed = spyOn(ready, "removeEventListener");
    await waitForCount(() => 2, count, ready);
    expect(removed).toHaveBeenCalledTimes(1);
  });

  test("waits for deferred producer notification, not count mutation alone", async () => {
    const ready = new EventTarget();
    let count = 0;
    let reads = 0;
    const waiting = waitForCount(() => { reads += 1; return count; }, 2, ready);
    const publish = Promise.withResolvers<void>();
    const producer = (async () => {
      await publish.promise;
      expect(reads).toBe(1);
      ready.dispatchEvent(new Event("ready"));
    })();
    count = 2;
    publish.resolve();
    await Promise.all([producer, waiting]);
    expect(reads).toBe(2);
    ready.dispatchEvent(new Event("ready"));
    expect(reads).toBe(2);
  });

  test("keeps same-count and higher-count waiters independent", async () => {
    const ready = new EventTarget();
    const removed = spyOn(ready, "removeEventListener");
    let count = 0;
    const first = waitForCount(() => count, 1, ready);
    const second = waitForCount(() => count, 1, ready);
    const later = waitForCount(() => count, 2, ready);
    count = 1;
    ready.dispatchEvent(new Event("ready"));
    await Promise.all([first, second]);
    expect(removed).toHaveBeenCalledTimes(2);
    count = 2;
    ready.dispatchEvent(new Event("ready"));
    await later;
    expect(removed).toHaveBeenCalledTimes(3);
  });

  test("a missing notification times out and removes only that waiter", async () => {
    const ready = new EventTarget();
    const removed = spyOn(ready, "removeEventListener");
    let count = 0;
    const expired = waitForCount(() => count, 1, ready, { timeoutMs: 0 });
    const remaining = waitForCount(() => count, 2, ready);
    // Even an updated count is not readiness without the producer's event.
    count = 1;
    await expect(expired).rejects.toBeInstanceOf(Error);
    expect(removed).toHaveBeenCalledTimes(1);
    count = 2;
    ready.dispatchEvent(new Event("ready"));
    await remaining;
    expect(removed).toHaveBeenCalledTimes(2);
  });

  test("abort cleans both listeners without cancelling an independent waiter", async () => {
    const ready = new EventTarget();
    const controller = new AbortController();
    const reason = new Error("test cancellation");
    const removedReady = spyOn(ready, "removeEventListener");
    const removedAbort = spyOn(controller.signal, "removeEventListener");
    let count = 0;
    const cancelled = waitForCount(() => count, 1, ready, { signal: controller.signal });
    const rejected = Promise.allSettled([cancelled]);
    const remaining = waitForCount(() => count, 1, ready);
    controller.abort(reason);
    expect(await rejected).toEqual([{ status: "rejected", reason }]);
    expect(removedReady).toHaveBeenCalledTimes(1);
    expect(removedAbort).toHaveBeenCalledTimes(1);
    count = 1;
    ready.dispatchEvent(new Event("ready"));
    await remaining;
    expect(removedReady).toHaveBeenCalledTimes(2);
  });

  test("an already-aborted signal rejects without leaving listeners", async () => {
    const ready = new EventTarget();
    const controller = new AbortController();
    const reason = new Error("test cancellation");
    controller.abort(reason);
    const removedReady = spyOn(ready, "removeEventListener");
    const removedAbort = spyOn(controller.signal, "removeEventListener");
    await expect(waitForCount(() => 0, 1, ready, { signal: controller.signal })).rejects.toBe(reason);
    expect(removedReady).toHaveBeenCalledTimes(1);
    expect(removedAbort).toHaveBeenCalledTimes(1);
  });
});

