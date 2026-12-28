import { expect, test } from "bun:test";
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
  "google-gemini-cli": "https://oauth2.googleapis.com/token",
  "google-antigravity": "https://oauth2.googleapis.com/token",
};

for (const [providerId, refreshEndpoint] of Object.entries(providers)) {
  test(`${providerId}: a renewed token survives a helper killed while the quota request hangs`, async () => {
    const helper = Bun.spawn(
      [process.execPath, "--preload", join(import.meta.dir, "late-token-upstream.ts"), join(bridge, "src/cli.ts"), "usage", "--stdin"],
      { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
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
