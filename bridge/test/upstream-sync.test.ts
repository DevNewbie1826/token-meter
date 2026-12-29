import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, posix, resolve } from "node:path";
import pin from "../upstream/pin.json";
import {
  APPLY_HINT,
  SHIM_LINKS,
  UPSTREAM_PROVIDERS,
  applyUpstream,
  checkAgainstRoot,
  formatCheckResult,
  verifyPinnedCopies,
} from "../scripts/sync-upstream";

const BRIDGE = resolve(import.meta.dir, "..");
const UPSTREAM = join(BRIDGE, "upstream");
const AUTH_DIR = "packages/catalog/src/compat/rules/auth";
const OAUTH_DIR = "packages/ai/src/registry/oauth";
const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function copyRegularFiles(src: string, dest: string, rel = ""): void {
  mkdirSync(dest, { recursive: true });
  for (const entry of readdirSync(join(src, rel), { withFileTypes: true })) {
    const relPath = rel ? posix.join(rel, entry.name) : entry.name;
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) copyRegularFiles(src, dest, relPath);
    else if (entry.isFile()) {
      mkdirSync(dirname(join(dest, relPath)), { recursive: true });
      writeFileSync(join(dest, relPath), readFileSync(join(src, relPath)));
    }
  }
}

function git(repo: string, args: string[]): string {
  const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

/** A temp git repo whose bridge/upstream path can be passed as targetDir. */
function makeGitTarget(base: string): { repo: string; target: string } {
  const repo = join(base, "repo");
  const target = join(repo, "bridge/upstream");
  mkdirSync(join(target, "copies"), { recursive: true });
  mkdirSync(join(target, "answers"), { recursive: true });
  writeFileSync(join(target, "copies/old.txt"), "old\n");
  writeFileSync(join(target, "answers/old.txt.txt"), "old answer\n");
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.name", "Test"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-qm", "init"]);
  return { repo, target };
}

function makeUpstreamStateCopy(base: string): string {
  const target = join(base, "state");
  mkdirSync(join(target, "copies"), { recursive: true });
  mkdirSync(join(target, "answers"), { recursive: true });
  writeFileSync(join(target, "pin.json"), readFileSync(join(UPSTREAM, "pin.json")));
  copyRegularFiles(join(UPSTREAM, "copies"), join(target, "copies"));
  copyRegularFiles(join(UPSTREAM, "answers"), join(target, "answers"));
  for (const link of SHIM_LINKS) {
    const dest = join(target, "copies", link.rel);
    mkdirSync(dirname(dest), { recursive: true });
    symlinkSync(link.target, dest);
  }
  return target;
}

/** Full invented upstream built from the real copies + answers + dummy login files. */
function makeFullUpstream(base: string): string {
  const root = join(base, "upstream");
  copyRegularFiles(join(UPSTREAM, "copies"), root);
  for (const provider of UPSTREAM_PROVIDERS) {
    const dest = join(root, provider.answer);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, readFileSync(join(UPSTREAM, "answers", `${basename(provider.answer)}.txt`)));
    for (const [dir, ...prefixes] of provider.login) {
      const file = join(root, dir, `${prefixes[0]}${dir === AUTH_DIR ? ".kdl" : ".ts"}`);
      if (existsSync(file)) continue;
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, dir === AUTH_DIR ? `auth "${prefixes[0]}" {}\n` : "// login fixture\n");
    }
  }
  return root;
}

/** Small invented upstream: one provider (Synthetic), four copied files. */
function makeSmallUpstream(base: string): string {
  const root = join(base, "small-upstream");
  const write = (rel: string, text: string | Buffer): void => {
    const dest = join(root, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, text);
  };
  write("LICENSE", "MIT tiny\n");
  write("packages/ai/package.json", '{"name":"@oh-my-pi/pi-ai","version":"9.9.9"}\n');
  for (const rel of ["packages/ai/src/usage/synthetic.ts", "packages/ai/src/usage/shared.ts"]) {
    write(rel, readFileSync(join(UPSTREAM, "copies", rel)));
  }
  write("packages/ai/test/synthetic-usage.test.ts", "// small invented answer\n");
  return root;
}

describe("upstream verification", () => {
  test("finds a changed byte in a copied file", () => {
    const target = makeUpstreamStateCopy(tempDir("tm-up-verify-"));
    expect(verifyPinnedCopies(target).copies).toBe(29);
    const file = join(target, "copies/packages/ai/src/usage/zai.ts");
    writeFileSync(file, readFileSync(file, "utf8").replace("ZAI", "ZAj"));
    expect(() => verifyPinnedCopies(target)).toThrow(/copy hash mismatch for packages\/ai\/src\/usage\/zai\.ts/);
  });

  test("finds an unpinned file under copies", () => {
    const target = makeUpstreamStateCopy(tempDir("tm-up-unpinned-"));
    writeFileSync(join(target, "copies/packages/ai/src/usage/unpinned.ts"), "export {};\n");
    expect(() => verifyPinnedCopies(target)).toThrow(/unpinned file in copies: packages\/ai\/src\/usage\/unpinned\.ts/);
  });

  test("rejects a protected shim link with a changed target", () => {
    const target = makeUpstreamStateCopy(tempDir("tm-up-link-target-"));
    const link = join(target, "copies/packages/ai/src/utils.ts");
    unlinkSync(link);
    symlinkSync("../../../../elsewhere.ts", link);
    expect(() => verifyPinnedCopies(target)).toThrow(/shim link target mismatch for packages\/ai\/src\/utils\.ts/);
  });

  test("rejects a missing protected shim link", () => {
    const target = makeUpstreamStateCopy(tempDir("tm-up-link-missing-"));
    unlinkSync(join(target, "copies/packages/ai/src/error/classes.ts"));
    expect(() => verifyPinnedCopies(target)).toThrow(
      /shim link missing or not a symlink: packages\/ai\/src\/error\/classes\.ts/,
    );
  });
});

describe("sync-upstream --check", () => {
  test("names changed, added and removed files and a provider removed upstream", () => {
    const base = tempDir("tm-up-check-");
    const root = makeFullUpstream(base);
    const { target } = makeGitTarget(base);
    applyUpstream({ tag: pin.tag, upstreamRoot: root, commit: "1".repeat(40), released: pin.released, targetDir: target });

    writeFileSync(join(root, "packages/ai/src/usage/zai.ts"), `${readFileSync(join(root, "packages/ai/src/usage/zai.ts"), "utf8")}\n// edit\n`);
    writeFileSync(join(root, "packages/ai/src/usage/extra-kimi.ts"), "export const extra = 1;\n");
    writeFileSync(join(root, "packages/ai/src/usage/kimi.ts"), `import "./extra-kimi";\n${readFileSync(join(root, "packages/ai/src/usage/kimi.ts"), "utf8")}`);
    rmSync(join(root, "packages/ai/src/utils/alibaba-token-plan-cookie.ts"));
    writeFileSync(join(root, AUTH_DIR, "kimi-code-extra.kdl"), 'auth "kimi-code-extra" {}\n');
    rmSync(join(root, OAUTH_DIR, "openai-codex.ts"));
    writeFileSync(join(root, "packages/ai/test/zai-usage.test.ts"), `${readFileSync(join(root, "packages/ai/test/zai-usage.test.ts"), "utf8")}\n// answer edit\n`);
    rmSync(join(root, "packages/ai/src/usage/synthetic.ts"));

    const result = checkAgainstRoot(target, root, pin.tag);
    const byId = (id: string) => result.providers.find(provider => provider.provider === id)!;
    expect(result.providers).toHaveLength(Object.keys(pin.answers).length);
    expect(byId("zai").quota.changed).toContain("packages/ai/src/usage/zai.ts");
    expect(byId("zai").answer.changed).toContain("packages/ai/test/zai-usage.test.ts");
    expect(byId("kimi").quota.changed).toContain("packages/ai/src/usage/kimi.ts");
    expect(byId("kimi").quota.added).toContain("packages/ai/src/usage/extra-kimi.ts");
    expect(byId("kimi").login.added).toContain("packages/catalog/src/compat/rules/auth/kimi-code-extra.kdl");
    expect(byId("alibaba-token-plan").quota.removed).toContain("packages/ai/src/utils/alibaba-token-plan-cookie.ts");
    expect(byId("openai-codex").login.removed).toContain("packages/ai/src/registry/oauth/openai-codex.ts");
    expect(byId("synthetic").removedUpstream).toBe(true);
    expect(byId("synthetic").quota.removed).toContain("packages/ai/src/usage/synthetic.ts");

    const output = formatCheckResult(result);
    expect(output).toContain("synthetic\n  provider: removed upstream");
    expect(output).toContain("  quota: changed packages/ai/src/usage/zai.ts");
    expect(output).toContain("added packages/ai/src/usage/extra-kimi.ts");
    expect(output).toContain("removed packages/ai/src/utils/alibaba-token-plan-cookie.ts");
    expect(output).toContain("  login: added packages/catalog/src/compat/rules/auth/kimi-code-extra.kdl");
    expect(output).toContain("  login: removed packages/ai/src/registry/oauth/openai-codex.ts");
    expect(output).toContain("  answer: changed packages/ai/test/zai-usage.test.ts");
  });
});

describe("sync-upstream --apply", () => {
  test("refuses to start when bridge/upstream has uncommitted changes", () => {
    const base = tempDir("tm-up-dirty-");
    const root = makeSmallUpstream(base);
    const { target } = makeGitTarget(base);
    writeFileSync(join(target, "copies/old.txt"), "dirty edit\n");

    expect(() =>
      applyUpstream({ tag: "v9.9.9", upstreamRoot: root, commit: "2".repeat(40), released: "2026-12-27", targetDir: target }),
    ).toThrow(/refusing to apply: .* has uncommitted changes/);
    expect(readFileSync(join(target, "copies/old.txt"), "utf8")).toBe("dirty edit\n");
    expect(existsSync(join(target, "pin.json"))).toBe(false);
  });

  test("refuses a dirty tree before trying to clone the upstream tag", () => {
    const base = tempDir("tm-up-dirty-cli-");
    const { repo, target } = makeGitTarget(base);
    mkdirSync(join(repo, "bridge/scripts"), { recursive: true });
    const script = join(repo, "bridge/scripts/sync-upstream.ts");
    writeFileSync(script, readFileSync(join(BRIDGE, "scripts/sync-upstream.ts")));
    writeFileSync(join(target, "copies/old.txt"), "dirty edit\n");

    const run = spawnSync(process.execPath, [script, "--apply", "v9.9.9"], {
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        https_proxy: "http://127.0.0.1:9",
        HTTPS_PROXY: "http://127.0.0.1:9",
        all_proxy: "http://127.0.0.1:9",
        ALL_PROXY: "http://127.0.0.1:9",
        no_proxy: "",
        NO_PROXY: "",
      },
      timeout: 30_000,
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(`refusing to apply: ${target} has uncommitted changes`);
    expect(run.stderr).not.toContain("clone");
    expect(readFileSync(join(target, "copies/old.txt"), "utf8")).toBe("dirty edit\n");
  });

  test("applies a small invented upstream into a state that --verify accepts", () => {
    const base = tempDir("tm-up-apply-");
    const root = makeSmallUpstream(base);
    const { target } = makeGitTarget(base);
    const result = applyUpstream({
      tag: "v9.9.9",
      upstreamRoot: root,
      commit: "3".repeat(40),
      released: "2026-12-27",
      targetDir: target,
    });

    expect(APPLY_HINT).toBe("git diff shows the change, git checkout undoes it");
    expect(result.pin.tag).toBe("v9.9.9");
    expect(result.pin.commit).toBe("3".repeat(40));
    expect(result.removedProviders).toContain("kimi");
    expect(result.removedProviders).not.toContain("synthetic");
    expect(readFileSync(join(target, "copies/LICENSE"), "utf8")).toBe("MIT tiny\n");
    expect(existsSync(join(target, "copies/packages/ai/src/usage/synthetic.ts"))).toBe(true);
    expect(existsSync(join(target, "copies/old.txt"))).toBe(false);
    expect(existsSync(join(target, "answers/old.txt.txt"))).toBe(false);
    expect(existsSync(join(target, "answers/synthetic-usage.test.ts.txt"))).toBe(true);

    const verified = verifyPinnedCopies(target);
    expect(verified.pin.version).toBe("9.9.9");
    expect(verified.copies).toBe(Object.keys(result.pin.copies).length);
    expect(verified.answers).toBe(1);
  });
});
