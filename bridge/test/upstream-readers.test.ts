import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const BRIDGE = resolve(import.meta.dir, "..");

const EXPECTED: Readonly<Record<string, string>> = {
  kimi: "kimi kimi-code:0,kimi-code:1",
  "openai-codex":
    "openai-codex openai-codex:primary,openai-codex:secondary,openai-codex:spark:primary,openai-codex:spark:secondary",
  claude: "claude anthropic:5h,anthropic:7d,anthropic:7d:fable",
  cursor: "cursor cursor:requests:gpt-4",
  zai: "zai zai:features:zread:1mo,zai:tokens:5h,zai:tokens:1w",
  "xai-oauth": "xai-oauth xai-oauth:credits:1w,xai-oauth:product:grokbuild:1w,xai-oauth:product:api:1w",
  "github-copilot": "github-copilot copilot:premium 1125/1500 credits",
  "minimax-code": "minimax-code general:4h,general:7d,video:24h,video:7d",
  "opencode-go": "opencode-go rolling-5h,weekly,monthly",
  "alibaba-token-plan": "alibaba-token-plan credits:monthly 0.0104",
  synthetic: "synthetic synthetic:usd:7d 0.92385",
  umans: "umans umans:requests:soft,umans:requests:hard,umans:concurrency",
};

describe("unchanged upstream readers through the shim", () => {
  test(
    `all ${Object.keys(EXPECTED).length} readers compile with bun build --compile, read one upstream example answer, and leave an empty HOME empty`,
    () => {
      const work = mkdtempSync(join(tmpdir(), "tm-upstream-readers-"));
      const home = join(work, "empty-home");
      mkdirSync(home);
      try {
        for (const [provider, expected] of Object.entries(EXPECTED)) {
          const outfile = join(work, provider);
          const build = spawnSync(
            process.execPath,
            ["build", `upstream/entries/${provider}.ts`, "--compile", "--outfile", outfile],
            { cwd: BRIDGE, encoding: "utf8", timeout: 120_000 },
          );
          if (build.status !== 0) {
            throw new Error(`compile failed for ${provider}: ${build.stderr || build.stdout}`);
          }
          const run = spawnSync(outfile, [], {
            encoding: "utf8",
            timeout: 30_000,
            env: { ...process.env, HOME: home },
          });
          if (run.status !== 0) {
            throw new Error(`run failed for ${provider}: ${run.stderr || run.stdout}`);
          }
          expect(run.stdout.trim()).toBe(expected);
        }
        expect(readdirSync(home)).toEqual([]);
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    },
    180_000,
  );
});
