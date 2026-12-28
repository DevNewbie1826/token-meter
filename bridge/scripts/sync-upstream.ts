/**
 * Upstream sync for the unchanged oh-my-pi usage readers. Single pin:
 * bridge/upstream/pin.json; upstream clones only under os.tmpdir().
 *   --check <tag>  per-provider changed/added/removed report
 *   --apply <tag>  rewrite copies, answers, links and pin
 *   --verify       verify local hashes and pin age
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, posix, resolve } from "node:path";

export const UPSTREAM_REPO_URL = "https://github.com/can1357/oh-my-pi.git";
export const UPSTREAM_DIR = resolve(import.meta.dir, "../upstream");
export const APPLY_HINT = "git diff shows the change, git checkout undoes it";
const PIN = "pin.json", AUTH = "packages/catalog/src/compat/rules/auth", OAUTH = "packages/ai/src/registry/oauth";
const SHIM_SKIPS = new Set(["packages/ai/src/utils.ts", "packages/ai/src/error/index.ts", "packages/ai/src/error/classes.ts"]);
export const SHIM_LINKS = [
  { rel: "packages/ai/src/utils.ts", target: "../../../../shim.ts" },
  { rel: "packages/ai/src/error/index.ts", target: "../../../../../shim.ts" },
  { rel: "packages/ai/src/error/classes.ts", target: "../../../../../shim.ts" },
] as const;
const PROTECTED = new Set(SHIM_LINKS.map(link => posix.join("copies", link.rel)));
type LoginDir = readonly [dir: string, ...prefixes: string[]];
export type UpstreamProvider = { readonly id: string; readonly reader: string; readonly answer: string; readonly login: readonly LoginDir[] };
const P = (id: string, reader: string, answer: string, login: readonly LoginDir[]): UpstreamProvider => ({
  id, reader: `packages/ai/src/${reader}`, answer: `packages/ai/test/${answer}`, login,
});
export const UPSTREAM_PROVIDERS: readonly UpstreamProvider[] = [
  P("kimi", "usage/kimi.ts", "kimi-usage.test.ts", [[AUTH, "kimi-code"], [OAUTH, "kimi"]]),
  P("openai-codex", "usage/openai-codex.ts", "openai-codex-usage.test.ts", [[AUTH, "openai-codex"], [OAUTH, "openai-codex"]]),
  P("claude", "usage/claude.ts", "claude-usage-endpoint.test.ts", [[AUTH, "anthropic"], [OAUTH, "anthropic"]]),
  P("cursor", "usage/cursor.ts", "cursor-usage.test.ts", [[AUTH, "cursor"], [OAUTH, "cursor", "pkce"]]),
  P("zai", "usage/zai.ts", "zai-usage.test.ts", [[AUTH, "zai"], [OAUTH, "zai"]]),
  P("xai-oauth", "usage/xai-oauth.ts", "xai-oauth-usage.test.ts", [[AUTH, "xai-oauth"], [OAUTH, "xai-oauth"]]),
  P("github-copilot", "usage/github-copilot.ts", "github-copilot-usage.test.ts", [[AUTH, "github-copilot"], [OAUTH, "github-copilot"]]),
  P("minimax-code", "usage/minimax-code.ts", "minimax-token-plan-usage.test.ts", [[AUTH, "minimax"]]),
  P("opencode-go", "usage/opencode-go.ts", "opencode-go-usage.test.ts", [[AUTH, "opencode-go"]]),
  P("alibaba-token-plan", "usage/alibaba-token-plan.ts", "alibaba-token-plan-usage.test.ts", [[AUTH, "alibaba-token-plan"], [OAUTH, "alibaba-token-plan"]]),
  P("synthetic", "usage/synthetic.ts", "synthetic-usage.test.ts", [[AUTH, "synthetic"]]),
  P("umans", "usage/umans.ts", "umans-usage.test.ts", [[AUTH, "umans"]]),
];

type Pin = { tag: string; version: string; commit: string; released: string; copies: Record<string, string>; answers: Record<string, string>; login: Record<string, string> };
type Changes = { changed: string[]; added: string[]; removed: string[] };
type ProviderCheck = { provider: string; removedUpstream: boolean; quota: Changes; login: Changes; answer: Changes };
type CheckResult = { tag: string; pin: Pin; providers: ProviderCheck[] };
type Meta = { tag: string; commit: string; released: string }; type DesiredState = { pin: Pin; files: Map<string, Buffer> };
type ApplyOptions = { tag: string; upstreamRoot: string; commit: string; released: string; targetDir?: string };
type ApplyResult = { pin: Pin; copiedFiles: number; answers: number; loginFiles: number; removedProviders: string[] };

const transpiler = new Bun.Transpiler({ loader: "ts" });
export const sha256 = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");
const sorted = (values: Iterable<string>): string[] => [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
const isHashMap = (value: unknown): boolean => !!value && typeof value === "object" && !Array.isArray(value) &&
  Object.values(value as Record<string, unknown>).every(hash => typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash));

export function loadPin(targetDir = UPSTREAM_DIR): Pin {
  const file = join(targetDir, PIN);
  if (!existsSync(file)) throw new Error(`pin not found: ${file}`);
  const pin = JSON.parse(readFileSync(file, "utf8")) as Pin;
  if (!pin || pin.tag !== `v${pin.version}` || typeof pin.commit !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(pin.released ?? "") ||
    !isHashMap(pin.copies) || !isHashMap(pin.answers) || !isHashMap(pin.login)) throw new Error(`invalid pin: ${file}`);
  return pin;
}
export const pinAgeDays = (pin: Pin, now = Date.now()): number => Math.floor((now - Date.parse(`${pin.released}T00:00:00Z`)) / 86_400_000);
export function assertPinFresh(pin: Pin, now = Date.now()): number {
  const age = pinAgeDays(pin, now);
  if (age > 30) throw new Error(`pin ${pin.tag} is ${age} days old (limit 30)`);
  return age;
}

function resolveImport(root: string, from: string, spec: string): string | null {
  const base = resolve(root, dirname(from), spec);
  const tries = [base, `${base}.ts`, join(base, "index.ts"), `${base}.json`];
  if (spec.endsWith(".js")) tries.unshift(`${base.slice(0, -3)}.ts`);
  for (const candidate of tries) {
    if (!existsSync(candidate)) continue;
    try { if (statSync(candidate).isFile()) return posix.normalize(candidate.slice(root.length + 1).split("\\").join("/")); } catch {}
  }
  return null;
}

/** Follow relative imports from `entry`; shim targets skipped; missing entry yields an empty set. */
export function collectClosure(root: string, entry: string): Set<string> {
  const seen = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const rel = queue.pop()!;
    if (seen.has(rel) || SHIM_SKIPS.has(rel) || !existsSync(join(root, rel))) continue;
    seen.add(rel);
    if (!rel.endsWith(".ts")) continue;
    for (const imported of transpiler.scanImports(readFileSync(join(root, rel), "utf8"))) {
      if (!imported.path.startsWith(".")) continue;
      const next = resolveImport(root, rel, imported.path);
      if (next && !SHIM_SKIPS.has(next)) queue.push(next);
    }
  }
  return seen;
}

const isLoginFile = (provider: UpstreamProvider, rel: string): boolean => {
  const dir = dirname(rel), name = basename(rel);
  return provider.login.some(([specDir, ...prefixes]) => specDir === dir && prefixes.some(prefix => name.startsWith(prefix)));
};
function loginFiles(root: string, provider: UpstreamProvider): string[] {
  const found = new Set<string>();
  for (const [dir, ...prefixes] of provider.login) {
    if (!existsSync(join(root, dir))) continue;
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true }))
      if (entry.isFile() && prefixes.some(prefix => entry.name.startsWith(prefix))) found.add(posix.join(dir, entry.name));
  }
  return sorted(found);
}
function collectCopies(root: string): string[] {
  const files = new Set<string>();
  for (const provider of UPSTREAM_PROVIDERS) {
    if (!existsSync(join(root, provider.reader))) continue; // removed upstream: named by --check, skipped here
    for (const rel of collectClosure(root, provider.reader)) files.add(rel);
  }
  if (!existsSync(join(root, "LICENSE"))) throw new Error("upstream LICENSE missing");
  files.add("LICENSE");
  return sorted(files);
}
const collectLogin = (root: string): string[] => sorted(new Set(UPSTREAM_PROVIDERS.flatMap(provider => loginFiles(root, provider))));

function filesUnder(dir: string): { rel: string; abs: string }[] {
  const out: { rel: string; abs: string }[] = [];
  const visit = (relDir: string): void => {
    if (!existsSync(join(dir, relDir))) return;
    for (const entry of readdirSync(join(dir, relDir), { withFileTypes: true })) {
      const rel = relDir ? posix.join(relDir, entry.name) : entry.name;
      if (entry.isSymbolicLink()) {
        if (!PROTECTED.has(posix.join("copies", rel))) throw new Error(`unexpected symlink in copies: ${rel}`);
      } else if (entry.isDirectory()) visit(rel);
      else if (entry.isFile()) out.push({ rel, abs: join(dir, rel) });
    }
  };
  visit("");
  return out;
}

function verifyShimLinks(targetDir: string): void {
  for (const link of SHIM_LINKS) {
    const rel = posix.join("copies", link.rel);
    const abs = join(targetDir, rel);
    const stat = lstatSync(abs, { throwIfNoEntry: false });
    if (!stat?.isSymbolicLink()) throw new Error(`shim link missing or not a symlink: ${link.rel}`);
    const actual = readlinkSync(abs);
    if (actual !== link.target) throw new Error(`shim link target mismatch for ${link.rel}: expected ${link.target}, got ${actual}`);
  }
}

/** G3: every copied file and answer matches its pin hash, and no unpinned file exists. */
export function verifyPinnedCopies(targetDir = UPSTREAM_DIR): { copies: number; answers: number; pin: Pin } {
  const pin = loadPin(targetDir);
  verifyShimLinks(targetDir);
  const seenCopies = new Set<string>();
  for (const { rel, abs } of filesUnder(join(targetDir, "copies"))) {
    const expected = pin.copies[rel];
    if (!expected) throw new Error(`unpinned file in copies: ${rel}`);
    const actual = sha256(readFileSync(abs));
    if (actual !== expected) throw new Error(`copy hash mismatch for ${rel}: pin ${expected}, local ${actual}`);
    seenCopies.add(rel);
  }
  for (const rel of Object.keys(pin.copies)) if (!seenCopies.has(rel)) throw new Error(`pinned copy missing: ${rel}`);
  const byFile = new Map(Object.keys(pin.answers).map(rel => [`${basename(rel)}.txt`, rel]));
  const seenAnswers = new Set<string>();
  for (const { rel, abs } of filesUnder(join(targetDir, "answers"))) {
    const upstream = byFile.get(rel);
    if (!upstream) throw new Error(`unpinned answer file: ${rel}`);
    if (sha256(readFileSync(abs)) !== pin.answers[upstream]) throw new Error(`answer hash mismatch for ${upstream}`);
    seenAnswers.add(upstream);
  }
  for (const rel of Object.keys(pin.answers)) if (!seenAnswers.has(rel)) throw new Error(`pinned answer missing: ${rel}`);
  return { copies: Object.keys(pin.copies).length, answers: Object.keys(pin.answers).length, pin };
}

export function checkAgainstRoot(targetDir: string, upstreamRoot: string, tag: string): CheckResult {
  const pin = loadPin(targetDir);
  const copiesRoot = join(targetDir, "copies");
  const upstreamHash = (rel: string): string | undefined => {
    const abs = join(upstreamRoot, rel);
    if (!existsSync(abs)) return undefined;
    try { return sha256(readFileSync(abs)); } catch { return undefined; }
  };
  const compare = (pinned: Set<string>, upstream: Set<string>, pinnedHash: (rel: string) => string | undefined): Changes => {
    const out: Changes = { changed: [], added: [], removed: [] };
    for (const rel of sorted(new Set([...pinned, ...upstream]))) {
      const a = pinned.has(rel), b = upstream.has(rel);
      if (a && !b) out.removed.push(rel);
      else if (!a && b) out.added.push(rel);
      else if (a && b) {
        const h1 = pinnedHash(rel), h2 = upstreamHash(rel);
        if (h1 !== undefined && h2 !== undefined && h1 !== h2) out.changed.push(rel);
      }
    }
    return out;
  };
  const providers = UPSTREAM_PROVIDERS.map((provider): ProviderCheck => {
    const closure = (root: string): Set<string> => new Set([...collectClosure(root, provider.reader)].filter(rel => !isLoginFile(provider, rel)));
    const quota = compare(closure(copiesRoot), closure(upstreamRoot), rel => pin.copies[rel] ?? pin.login[rel]);
    const pinnedLogin = new Set(Object.keys(pin.login).filter(rel => isLoginFile(provider, rel)));
    const login = compare(pinnedLogin, new Set(loginFiles(upstreamRoot, provider)), rel => pin.login[rel]);
    const answer = compare(new Set(pin.answers[provider.answer] ? [provider.answer] : []),
      new Set(existsSync(join(upstreamRoot, provider.answer)) ? [provider.answer] : []), rel => pin.answers[rel]);
    return { provider: provider.id, removedUpstream: !existsSync(join(upstreamRoot, provider.reader)), quota, login, answer };
  });
  return { tag, pin, providers };
}

const formatChanges = (c: Changes): string => [
  c.changed.length > 0 ? `changed ${c.changed.join(", ")}` : "",
  c.added.length > 0 ? `added ${c.added.join(", ")}` : "",
  c.removed.length > 0 ? `removed ${c.removed.join(", ")}` : "",
].filter(Boolean).join("; ") || "unchanged";
export function formatCheckResult(result: CheckResult): string {
  return [`upstream check ${result.tag} (pinned ${result.pin.tag})`, ...result.providers.flatMap(p => [
    p.provider,
    ...(p.removedUpstream ? ["  provider: removed upstream"] : []),
    `  quota: ${formatChanges(p.quota)}`, `  login: ${formatChanges(p.login)}`, `  answer: ${formatChanges(p.answer)}`,
  ])].join("\n") + "\n";
}

/** Read and hash every upstream file in memory before apply removes anything. */
export function buildDesiredState(upstreamRoot: string, meta: Meta): DesiredState {
  const pkg = JSON.parse(readFileSync(join(upstreamRoot, "packages/ai/package.json"), "utf8")) as { version?: string };
  const version = pkg.version;
  if (!version || meta.tag !== `v${version}`) throw new Error(`tag ${meta.tag} does not match upstream version ${version}`);
  const copies: Record<string, string> = {}, answers: Record<string, string> = {}, login: Record<string, string> = {};
  const files = new Map<string, Buffer>();
  const add = (key: string, bytes: Buffer): string => { files.set(key, bytes); return sha256(bytes); };
  for (const rel of collectCopies(upstreamRoot)) copies[rel] = add(posix.join("copies", rel), readFileSync(join(upstreamRoot, rel)));
  for (const answer of sorted(UPSTREAM_PROVIDERS.map(provider => provider.answer))) {
    if (!existsSync(join(upstreamRoot, answer))) continue; // provider removed upstream
    answers[answer] = add(posix.join("answers", `${basename(answer)}.txt`), readFileSync(join(upstreamRoot, answer)));
  }
  for (const rel of collectLogin(upstreamRoot)) login[rel] = sha256(readFileSync(join(upstreamRoot, rel)));
  const pin: Pin = { tag: meta.tag, version, commit: meta.commit, released: meta.released, copies, answers, login };
  files.set(PIN, Buffer.from(`${JSON.stringify(pin, null, 2)}\n`));
  return { pin, files };
}

function dirtyUnder(targetDir: string): string {
  const result = spawnSync("git", ["-C", targetDir, "status", "--porcelain", "--untracked-files=all", "--", "."], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`unable to check git status in ${targetDir}: ${result.stderr}`);
  return result.stdout.trim();
}

function assertCleanTarget(targetDir: string): void {
  if (dirtyUnder(targetDir) !== "") throw new Error(`refusing to apply: ${targetDir} has uncommitted changes`);
}

/** G2: refuse on uncommitted changes, read everything first, then replace copies/answers/links/pin. Git is rollback. */
export function applyUpstream(options: ApplyOptions): ApplyResult {
  const targetDir = options.targetDir ?? UPSTREAM_DIR;
  assertCleanTarget(targetDir);
  const desired = buildDesiredState(options.upstreamRoot, { tag: options.tag, commit: options.commit, released: options.released });
  rmSync(join(targetDir, "copies"), { recursive: true, force: true });
  rmSync(join(targetDir, "answers"), { recursive: true, force: true });
  for (const [rel, bytes] of desired.files) {
    mkdirSync(dirname(join(targetDir, rel)), { recursive: true });
    writeFileSync(join(targetDir, rel), bytes);
  }
  for (const link of SHIM_LINKS) {
    const dest = join(targetDir, "copies", link.rel);
    mkdirSync(dirname(dest), { recursive: true });
    symlinkSync(link.target, dest);
  }
  return {
    pin: desired.pin, copiedFiles: Object.keys(desired.pin.copies).length, answers: Object.keys(desired.pin.answers).length,
    loginFiles: Object.keys(desired.pin.login).length,
    removedProviders: UPSTREAM_PROVIDERS.filter(provider => !existsSync(join(options.upstreamRoot, provider.reader))).map(provider => provider.id),
  };
}

export function resolveGitMeta(upstreamRoot: string, tag: string): Meta {
  const git = (args: string[]): string => {
    const result = spawnSync("git", ["-C", upstreamRoot, ...args], { encoding: "utf8" });
    if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.trim()}`);
    return result.stdout.trim();
  };
  return { tag, commit: git(["rev-parse", "HEAD"]), released: git(["log", "-1", "--format=%cs"]) };
}

export function cloneUpstreamTag(tag: string): { root: string; cleanup: () => void } {
  if (!/^v\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(tag)) throw new Error(`invalid release tag: ${tag}`);
  const temp = mkdtempSync(join(tmpdir(), "sync-upstream-"));
  const root = join(temp, "repo");
  const cleanup = (): void => rmSync(temp, { recursive: true, force: true });
  const clone = spawnSync("git", ["clone", "--depth", "1", "--branch", tag, "--no-tags", UPSTREAM_REPO_URL, root], { encoding: "utf8" });
  if (clone.status !== 0) { cleanup(); throw new Error(`unable to clone upstream tag ${tag}: ${(clone.stderr || "").trim()}`); }
  return { root, cleanup };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flagValue = (flag: string): string | undefined => { const index = args.indexOf(flag); return index === -1 ? undefined : args[index + 1]; };
  try {
    if (args.includes("--verify")) {
      const verified = verifyPinnedCopies();
      console.log(`verified ${verified.copies} copied files and ${verified.answers} answers at ${verified.pin.tag} (${verified.pin.commit}); pin age ${assertPinFresh(verified.pin)} day(s)`);
    } else if (args.includes("--check") || args.includes("--apply")) {
      const apply = args.includes("--apply");
      const flag = apply ? "--apply" : "--check";
      const tag = flagValue(flag);
      if (!tag) throw new Error(`${flag} needs a release tag`);
      if (apply) assertCleanTarget(UPSTREAM_DIR);
      else verifyPinnedCopies();
      const clone = cloneUpstreamTag(tag);
      try {
        const meta = resolveGitMeta(clone.root, tag);
        if (apply) {
          const result = applyUpstream({ tag: meta.tag, upstreamRoot: clone.root, commit: meta.commit, released: meta.released });
          console.log(`applied ${result.pin.tag} (${result.pin.commit}): ${result.copiedFiles} copies, ${result.answers} answers, ${result.loginFiles} login files`);
          if (result.removedProviders.length > 0) console.log(`removed upstream: ${result.removedProviders.join(", ")}`);
          console.log(APPLY_HINT);
        } else {
          process.stdout.write(formatCheckResult(checkAgainstRoot(UPSTREAM_DIR, clone.root, meta.tag)));
        }
      } finally { clone.cleanup(); }
    } else {
      console.error("usage: bun scripts/sync-upstream.ts --check <tag> | --apply <tag> | --verify");
      process.exitCode = 2;
    }
  } catch (error) {
    console.error(`sync-upstream failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
