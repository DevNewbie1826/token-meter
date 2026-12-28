import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { authPolicyFor } from "../upstream/shim";

const SHIM_URL = pathToFileURL(resolve(import.meta.dir, "../upstream/shim.ts")).href;
const FIXED_NOW_MS = Date.UTC(1994, 10, 6, 8, 0, 0);

function retryHintInTimeZone(header: string, timeZone: string): number | undefined {
  const script = [
    `const { extractRetryHint } = await import(${JSON.stringify(SHIM_URL)});`,
    `Date.now = () => ${FIXED_NOW_MS};`,
    `console.log(extractRetryHint(new Headers({ "retry-after": ${JSON.stringify(header)} })) ?? "undefined");`,
  ].join("\n");
  const run = spawnSync(process.execPath, ["-e", script], {
    encoding: "utf8",
    env: { ...process.env, TZ: timeZone },
  });
  if (run.status !== 0) throw new Error(`helper failed: ${run.stderr || run.stdout}`);
  const output = run.stdout.trim();
  return output === "undefined" ? undefined : Number(output);
}

describe("upstream shim helpers", () => {
  test("treats a zone-less asctime Retry-After date as GMT", () => {
    expect(retryHintInTimeZone("Sun Nov 6 08:49:37 1994", "America/Los_Angeles")).toBe(2_977_000);
  });

  test("marks the providers upstream rules.json treats as org-scoped", () => {
    expect(authPolicyFor("anthropic")).toEqual({ orgScopedIdentity: true });
    expect(authPolicyFor("openai-codex")).toEqual({ orgScopedIdentity: true });
    expect(authPolicyFor("devin")).toEqual({ orgScopedIdentity: true });
    expect(authPolicyFor("cursor")).toBeUndefined();
  });
});
