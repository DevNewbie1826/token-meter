import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, posix, resolve } from "node:path";
import {
  SHIM_LINKS,
  UPSTREAM_PROVIDERS,
  applyUpstream,
  assertPinFresh,
  checkAgainstRoot,
  formatCheckResult,
  loadPin,
  pinAgeDays,
  sha256,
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
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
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

function makeFakeUpstream(base: string): string {
  const root = join(base, "upstream");
  copyRegularFiles(join(UPSTREAM, "copies"), root);
  const answerDir = join(UPSTREAM, "answers");
  for (const provider of UPSTREAM_PROVIDERS) {
    const local = join(answerDir, `${basename(provider.answer)}.txt`);
    const dest = join(root, provider.answer);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, readFileSync(local));
  }
  for (const provider of UPSTREAM_PROVIDERS) {
    for (const spec of provider.loginDirs) {
      const prefix = spec.prefixes[0]!;
      const ext = spec.dir === AUTH_DIR ? ".kdl" : ".ts";
      const dest = join(root, spec.dir, `${prefix}${ext}`);
      if (existsSync(dest)) continue;
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, spec.dir === AUTH_DIR ? `auth "${prefix}" {}\n` : "// login fixture\n");
    }
  }
  return root;
}

function makeTarget(base: string): string {
  const target = join(base, "target");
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

function seedApplied(base: string): { root: string; target: string; commit: string; released: string } {
  const root = makeFakeUpstream(base);
  const target = makeTarget(base);
  const commit = "1".repeat(40);
  const released = "2026-12-27";
  applyUpstream({ tag: "v19.8.15", upstreamRoot: root, commit, released, targetDir: target });
  return { root, target, commit, released };
}

function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const visit = (rel: string): void => {
    const abs = join(dir, rel);
    if (!existsSync(abs)) return;
    const entry = lstatSync(abs);
    if (entry.isSymbolicLink()) {
      out[`link:${rel}`] = readlinkSync(abs);
      return;
    }
    if (entry.isDirectory()) {
      for (const name of readdirSync(abs)) visit(rel ? posix.join(rel, name) : name);
      return;
    }
    if (entry.isFile()) out[rel] = sha256(readFileSync(abs));
  };
  visit("");
  return out;
}

describe("upstream pin", () => {
  test("is defined once and is fresh within 30 days", () => {
    const pin = loadPin();
    expect(pin.tag).toBe("v19.8.15");
    expect(pin.version).toBe("19.8.15");
    expect(pin.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(pin.released).toBe("2026-12-27");

    const releasedMs = Date.parse(`${pin.released}T00:00:00Z`);
    expect(pinAgeDays(pin, releasedMs + 30 * 86_400_000)).toBe(30);
    expect(assertPinFresh(pin, releasedMs + 30 * 86_400_000)).toBe(30);
    expect(pinAgeDays(pin, releasedMs + 31 * 86_400_000)).toBe(31);
    expect(() => assertPinFresh(pin, releasedMs + 31 * 86_400_000)).toThrow(/31 days old/);

    const authored = [
      "upstream/shim.ts",
      "scripts/sync-upstream.ts",
      ...UPSTREAM_PROVIDERS.map(provider => `upstream/entries/${provider.id}.ts`),
    ].map(rel => readFileSync(join(BRIDGE, rel), "utf8"));
    for (const source of authored) expect(source).not.toContain(pin.version);
    expect(readFileSync(join(UPSTREAM, "shim.ts"), "utf8")).toContain("pin.version");
  });
});

describe("upstream copy hashes (G3)", () => {
  test("every copied file and upstream test answer matches the pin", () => {
    const verified = verifyPinnedCopies();
    expect(verified.copies).toBe(29);
    expect(verified.answers).toBe(12);
    expect(Object.keys(verified.pin.login)).toHaveLength(28);
  });

  test("catches one changed byte in a copied upstream file", () => {
    const base = tempDir("tm-upstream-hash-");
    const target = makeTarget(base);
    expect(verifyPinnedCopies(target).copies).toBe(29);
    const file = join(target, "copies/packages/ai/src/usage/zai.ts");
    const original = readFileSync(file, "utf8");
    writeFileSync(file, original.replace("ZAI", "ZAj"));
    expect(() => verifyPinnedCopies(target)).toThrow(/copy hash mismatch for packages\/ai\/src\/usage\/zai\.ts/);
  });

  test("catches one changed byte in an upstream test answer", () => {
    const base = tempDir("tm-upstream-answer-hash-");
    const target = makeTarget(base);
    const file = join(target, "answers/zai-usage.test.ts.txt");
    writeFileSync(file, readFileSync(file, "utf8").replace("zai", "zaI"));
    expect(() => verifyPinnedCopies(target)).toThrow(/answer hash mismatch for packages\/ai\/test\/zai-usage\.test\.ts/);
  });
});

describe("sync-upstream --check", () => {
  test("reports per-provider quota, login and answer additions, changes and removals", () => {
    const base = tempDir("tm-upstream-check-");
    const { root, target } = seedApplied(base);

    const clean = checkAgainstRoot(target, root, "v19.8.15");
    expect(clean.providers).toHaveLength(12);
    for (const provider of clean.providers) {
      expect(provider.quota).toEqual({ changed: [], added: [], removed: [] });
      expect(provider.login).toEqual({ changed: [], added: [], removed: [] });
      expect(provider.answer).toEqual({ changed: [], added: [], removed: [] });
    }
    expect(formatCheckResult(clean)).toContain("kimi\n  quota: unchanged\n  login: unchanged");

    // Changed quota file, added quota dependency, added login file, removed login file, removed quota dependency, changed answer.
    const zaiFile = join(root, "packages/ai/src/usage/zai.ts");
    writeFileSync(zaiFile, `${readFileSync(zaiFile, "utf8")}\n// upstream edit\n`);
    writeFileSync(join(root, "packages/ai/src/usage/extra-kimi.ts"), "export const extraKimi = 1;\n");
    const kimiFile = join(root, "packages/ai/src/usage/kimi.ts");
    writeFileSync(kimiFile, `import "./extra-kimi";\n${readFileSync(kimiFile, "utf8")}`);
    writeFileSync(join(root, AUTH_DIR, "kimi-code-extra.kdl"), 'auth "kimi-code-extra" {}\n');
    rmSync(join(root, OAUTH_DIR, "openai-codex.ts"));
    rmSync(join(root, "packages/ai/src/utils/alibaba-token-plan-cookie.ts"));
    const zaiAnswer = join(root, "packages/ai/test/zai-usage.test.ts");
    writeFileSync(zaiAnswer, `${readFileSync(zaiAnswer, "utf8")}\n// answer edit\n`);

    const result = checkAgainstRoot(target, root, "newer-tag");
    const byId = (id: string) => result.providers.find(provider => provider.provider === id)!;

    expect(byId("zai").quota.changed).toContain("packages/ai/src/usage/zai.ts");
    expect(byId("zai").answer.changed).toContain("packages/ai/test/zai-usage.test.ts");
    expect(byId("kimi").quota.changed).toContain("packages/ai/src/usage/kimi.ts");
    expect(byId("kimi").quota.added).toContain("packages/ai/src/usage/extra-kimi.ts");
    expect(byId("kimi").login.added).toContain("packages/catalog/src/compat/rules/auth/kimi-code-extra.kdl");
    expect(byId("openai-codex").login.removed).toContain("packages/ai/src/registry/oauth/openai-codex.ts");
    expect(byId("alibaba-token-plan").quota.removed).toContain("packages/ai/src/utils/alibaba-token-plan-cookie.ts");

    const output = formatCheckResult(result);
    expect(output).toContain("upstream check newer-tag (pinned v19.8.15)");
    expect(output).toContain("  quota: changed packages/ai/src/usage/zai.ts");
    expect(output).toContain("  login: added packages/catalog/src/compat/rules/auth/kimi-code-extra.kdl");
    expect(output).toContain("  login: removed packages/ai/src/registry/oauth/openai-codex.ts");
  });
});

describe("sync-upstream --apply", () => {
  test("updates copies, test answers, licence text and pin together", () => {
    const base = tempDir("tm-upstream-apply-");
    const { root, target } = seedApplied(base);

    writeFileSync(join(root, "LICENSE"), "MIT licence fixture v2\n");
    const syntheticCopy = join(root, "packages/ai/src/usage/synthetic.ts");
    writeFileSync(syntheticCopy, `${readFileSync(syntheticCopy, "utf8")}\n// v2\n`);
    const syntheticAnswer = join(root, "packages/ai/test/synthetic-usage.test.ts");
    writeFileSync(syntheticAnswer, `${readFileSync(syntheticAnswer, "utf8")}\n// answer v2\n`);
    writeFileSync(join(root, AUTH_DIR, "kimi-code-v2.kdl"), 'auth "kimi-code-v2" {}\n');

    const commit = "2".repeat(40);
    const result = applyUpstream({
      tag: "v19.8.15",
      upstreamRoot: root,
      commit,
      released: "2026-12-28",
      targetDir: target,
    });
    expect(result.pin.commit).toBe(commit);
    expect(result.pin.released).toBe("2026-12-28");
    expect(readFileSync(join(target, "copies/LICENSE"), "utf8")).toBe("MIT licence fixture v2\n");
    expect(readFileSync(join(target, "copies/packages/ai/src/usage/synthetic.ts"), "utf8")).toContain("// v2");
    expect(readFileSync(join(target, "answers/synthetic-usage.test.ts.txt"), "utf8")).toContain("// answer v2");
    expect(Object.keys(result.pin.login)).toContain("packages/catalog/src/compat/rules/auth/kimi-code-v2.kdl");

    const verified = verifyPinnedCopies(target);
    expect(verified.pin.commit).toBe(commit);
    const clean = checkAgainstRoot(target, root, "v19.8.15");
    for (const provider of clean.providers) {
      expect(provider.quota).toEqual({ changed: [], added: [], removed: [] });
      expect(provider.login).toEqual({ changed: [], added: [], removed: [] });
      expect(provider.answer).toEqual({ changed: [], added: [], removed: [] });
    }
  });

  test("leaves everything unchanged when staging fails", () => {
    const base = tempDir("tm-upstream-apply-fail-stage-");
    const { root, target } = seedApplied(base);
    writeFileSync(join(target, "copies/LICENSE"), readFileSync(join(target, "copies/LICENSE")));
    const before = snapshot(target);

    writeFileSync(join(root, "LICENSE"), "changed licence\n");
    rmSync(join(root, "packages/ai/test/kimi-usage.test.ts"));

    expect(() =>
      applyUpstream({
        tag: "v19.8.15",
        upstreamRoot: root,
        commit: "3".repeat(40),
        released: "2026-12-29",
        targetDir: target,
      }),
    ).toThrow();
    expect(snapshot(target)).toEqual(before);
  });

  test("rolls back partially written files when a write fails mid-apply", () => {
    const base = tempDir("tm-upstream-apply-midfail-");
    const { root, target } = seedApplied(base);
    const before = snapshot(target);

    // Changes that commit before the read-only usage directory.
    writeFileSync(join(root, "LICENSE"), "licence mid-fail\n");
    writeFileSync(join(root, "packages/ai/src/auth/usage-report.ts"), `${readFileSync(join(root, "packages/ai/src/auth/usage-report.ts"), "utf8")}\n// mid-fail\n`);
    writeFileSync(join(root, "packages/ai/test/synthetic-usage.test.ts"), `${readFileSync(join(root, "packages/ai/test/synthetic-usage.test.ts"), "utf8")}\n// mid-fail\n`);
    writeFileSync(join(root, "packages/ai/src/usage/zai.ts"), `${readFileSync(join(root, "packages/ai/src/usage/zai.ts"), "utf8")}\n// mid-fail\n`);

    const readOnlyDir = join(target, "copies/packages/ai/src/usage");
    chmodSync(readOnlyDir, 0o555);
    try {
      expect(() =>
        applyUpstream({
          tag: "v19.8.15",
          upstreamRoot: root,
          commit: "4".repeat(40),
          released: "2026-12-30",
          targetDir: target,
        }),
      ).toThrow();
    } finally {
      chmodSync(readOnlyDir, 0o755);
    }
    expect(snapshot(target)).toEqual(before);
  });
});
