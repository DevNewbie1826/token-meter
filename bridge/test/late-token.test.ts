import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BridgeError } from "../src/protocol-core";
import { durableRotation, withRotationScope } from "../src/auth/refresh";

const bridge = join(import.meta.dir, "..");
const providers = {
  "kimi-code": "https://auth.kimi.com/api/oauth/token",
  "openai-codex": "https://auth.openai.com/oauth/token",
  anthropic: "https://api.anthropic.com/v1/oauth/token",
  cursor: "https://api2.cursor.sh/auth/exchange_user_api_key",
  "xai-oauth": "https://auth.x.ai/oauth2/token",
};

function startHelper(providerId: string, refreshEndpoint: string, env: Record<string, string> = {}) {
  const helper = Bun.spawn(
    [process.execPath, "--preload", join(import.meta.dir, "late-token-upstream.ts"), join(bridge, "src/cli.ts"), "usage", "--stdin"],
    { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } },
  );
  const now = Date.now();
  helper.stdin.write(JSON.stringify({
    schemaVersion: "1.3.0",
    requestId: "00000000-0000-4000-8000-000000000001",
    operation: "fetchUsage",
    providerId,
    connectorId: providerId,
    accountRef: "00000000-0000-4000-8000-000000000002",
    requestedAtMs: now,
    deadlineAtMs: now + 30_000,
    credential: {
      kind: "oauth",
      secret: "old-access",
      oauth: {
        access: "old-access",
        refresh: "old-refresh",
        expiresAtMs: 1,
        refreshEndpoint,
        clientId: "client",
        identity: { projectId: "project", accountId: "account" },
      },
    },
  }));
  helper.stdin.end();
  return helper;
}

for (const [providerId, refreshEndpoint] of Object.entries(providers)) {
  test(`${providerId}: a renewed token survives a helper killed while the quota request hangs`, async () => {
    const helper = startHelper(providerId, refreshEndpoint);

    // The renewal is done and the quota request is open: the worst moment.
    const stderr = helper.stderr.getReader();
    const first = await stderr.read();
    helper.kill("SIGKILL");
    await helper.exited;
    const stdout = await new Response(helper.stdout).text();

    expect(new TextDecoder().decode(first.value)).toBe("unanswered\n");
    const notice = JSON.parse(stdout);
    expect(notice).toMatchObject({
      status: "rotated",
      providerId,
      refreshedCredential: { kind: "oauth", oauth: { refresh: "new-refresh" } },
    });
  });
}

for (const [providerId, refreshEndpoint] of Object.entries(providers)) {
  test(`${providerId}: a helper that is asked to end hands over the login it is renewing, and asks nothing more`, async () => {
    const helper = startHelper(providerId, refreshEndpoint, { SLOW_EXCHANGE: "1" });
    const first = await helper.stderr.getReader().read();
    helper.kill("SIGTERM");
    const stdout = await new Response(helper.stdout).text();

    expect(new TextDecoder().decode(first.value)).toBe("exchanging\n");
    expect(await helper.exited).toBe(143);
    expect(JSON.parse(stdout)).toMatchObject({
      status: "rotated",
      refreshedCredential: { kind: "oauth", oauth: { refresh: "new-refresh" } },
    });
  });
}

test("a helper that is renewing nothing ends at once", async () => {
  const helper = startHelper("anthropic", providers.anthropic);
  await helper.stderr.getReader().read();
  const asked = performance.now();
  helper.kill("SIGTERM");
  await helper.exited;
  expect(performance.now() - asked).toBeLessThan(500);
});

test("a stopped renewal that never answers ends at its request deadline", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "token-meter-renewal-deadline-"));
  const script = join(scratch, "stopped-renewal.ts");
  writeFileSync(script, `
import { durableRotation, withRotationScope } from ${JSON.stringify(join(bridge, "src/auth/refresh.ts"))};
setInterval(() => undefined, 1000);
const rotate = durableRotation(async () => {
  process.stderr.write("exchanging\\n");
  return await new Promise(() => {});
});
withRotationScope({
  deadlineAtMs: Date.now() + 5500,
  onRotated: () => process.stdout.write("rotated\\n"),
}, () => rotate()).catch(() => undefined);
`);
  const helper = Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "pipe" });
  try {
    const first = await helper.stderr.getReader().read();
    expect(new TextDecoder().decode(first.value)).toBe("exchanging\n");
    const asked = performance.now();
    helper.kill("SIGTERM");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<"timeout">(resolve => {
      timer = setTimeout(() => resolve("timeout"), 7_000);
    });
    const exited = await Promise.race([
      helper.exited.then(code => ({ code })),
      timedOut,
    ]);
    if (timer !== undefined) clearTimeout(timer);
    if (exited === "timeout") {
      helper.kill("SIGKILL");
      await helper.exited;
    }
    expect(exited).toEqual({ code: 143 });
    expect(performance.now() - asked).toBeLessThan(6_500);
    expect(await new Response(helper.stdout).text()).toBe("");
  } finally {
    if (helper.exitCode === null) {
      helper.kill("SIGKILL");
      await helper.exited;
    }
    rmSync(scratch, { recursive: true, force: true });
  }
}, 10_000);

test("a token is not renewed when the deadline is too close to receive it", async () => {
  let exchanges = 0;
  const rotate = durableRotation(async () => {
    exchanges += 1;
    return { kind: "none" as const };
  });
  const onRotated = (): void => undefined;

  await expect(withRotationScope({ deadlineAtMs: Date.now() + 1_000, onRotated }, rotate))
    .rejects.toBeInstanceOf(BridgeError);
  expect(exchanges).toBe(0);
  await withRotationScope({ deadlineAtMs: Date.now() + 30_000, onRotated }, rotate);
  expect(exchanges).toBe(1);
});
