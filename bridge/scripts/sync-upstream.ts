/**
 * Upstream sync for the unchanged oh-my-pi usage readers.
 *
 * Usage:
 *   bun scripts/sync-upstream.ts --check <tag>   # compare tracked files with an upstream tag
 *   bun scripts/sync-upstream.ts --apply <tag>   # stage and atomically update copies/tests/licence/pin
 *   bun scripts/sync-upstream.ts --verify        # verify local copies against pin hashes + pin age
 *
 * The single pin lives in bridge/upstream/pin.json. Upstream is cloned only
 * into os.tmpdir() (TMPDIR) and removed afterwards.
 */

import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, join, posix, resolve } from "node:path";

export const UPSTREAM_REPO_URL = "https://github.com/can1357/oh-my-pi.git";
export const UPSTREAM_DIR = resolve(import.meta.dir, "../upstream");
export const PIN_FILENAME = "pin.json";
export const MAX_PIN_AGE_DAYS = 30;

/** Local files that are not upstream copies: relative imports land on the one shim file. */
export const SHIM_SKIP_PATHS = new Set([
  "packages/ai/src/utils.ts",
  "packages/ai/src/error/index.ts",
  "packages/ai/src/error/classes.ts",
]);

export const SHIM_LINKS: readonly { readonly rel: string; readonly target: string }[] = [
  { rel: "packages/ai/src/utils.ts", target: "../../../../shim.ts" },
  { rel: "packages/ai/src/error/index.ts", target: "../../../../../shim.ts" },
  { rel: "packages/ai/src/error/classes.ts", target: "../../../../../shim.ts" },
];

type LoginDirSpec = { readonly dir: string; readonly prefixes: readonly string[] };

export type UpstreamProvider = {
  readonly id: string;
  readonly reader: string;
  readonly answer: string;
  readonly loginDirs: readonly LoginDirSpec[];
};

const AUTH_DIR = "packages/catalog/src/compat/rules/auth";
const OAUTH_DIR = "packages/ai/src/registry/oauth";

export const UPSTREAM_PROVIDERS: readonly UpstreamProvider[] = [
  {
    id: "kimi",
    reader: "packages/ai/src/usage/kimi.ts",
    answer: "packages/ai/test/kimi-usage.test.ts",
    loginDirs: [
      { dir: AUTH_DIR, prefixes: ["kimi-code"] },
      { dir: OAUTH_DIR, prefixes: ["kimi"] },
    ],
  },
  {
    id: "openai-codex",
    reader: "packages/ai/src/usage/openai-codex.ts",
    answer: "packages/ai/test/openai-codex-usage.test.ts",
    loginDirs: [
      { dir: AUTH_DIR, prefixes: ["openai-codex"] },
      { dir: OAUTH_DIR, prefixes: ["openai-codex"] },
    ],
  },
  {
    id: "claude",
    reader: "packages/ai/src/usage/claude.ts",
    answer: "packages/ai/test/claude-usage-endpoint.test.ts",
    loginDirs: [
      { dir: AUTH_DIR, prefixes: ["anthropic"] },
      { dir: OAUTH_DIR, prefixes: ["anthropic"] },
    ],
  },
  {
    id: "cursor",
    reader: "packages/ai/src/usage/cursor.ts",
    answer: "packages/ai/test/cursor-usage.test.ts",
    loginDirs: [
      { dir: AUTH_DIR, prefixes: ["cursor"] },
      { dir: OAUTH_DIR, prefixes: ["cursor", "pkce"] },
    ],
  },
  {
    id: "zai",
    reader: "packages/ai/src/usage/zai.ts",
    answer: "packages/ai/test/zai-usage.test.ts",
    loginDirs: [
      { dir: AUTH_DIR, prefixes: ["zai"] },
      { dir: OAUTH_DIR, prefixes: ["zai"] },
    ],
  },
  {
    id: "xai-oauth",
    reader: "packages/ai/src/usage/xai-oauth.ts",
    answer: "packages/ai/test/xai-oauth-usage.test.ts",
    loginDirs: [
      { dir: AUTH_DIR, prefixes: ["xai-oauth"] },
      { dir: OAUTH_DIR, prefixes: ["xai-oauth"] },
    ],
  },
  {
    id: "github-copilot",
    reader: "packages/ai/src/usage/github-copilot.ts",
    answer: "packages/ai/test/github-copilot-usage.test.ts",
    loginDirs: [
      { dir: AUTH_DIR, prefixes: ["github-copilot"] },
      { dir: OAUTH_DIR, prefixes: ["github-copilot"] },
    ],
  },
  {
    id: "minimax-code",
    reader: "packages/ai/src/usage/minimax-code.ts",
    answer: "packages/ai/test/minimax-token-plan-usage.test.ts",
    loginDirs: [{ dir: AUTH_DIR, prefixes: ["minimax"] }],
  },
  {
    id: "opencode-go",
    reader: "packages/ai/src/usage/opencode-go.ts",
    answer: "packages/ai/test/opencode-go-usage.test.ts",
    loginDirs: [{ dir: AUTH_DIR, prefixes: ["opencode-go"] }],
  },
  {
    id: "alibaba-token-plan",
    reader: "packages/ai/src/usage/alibaba-token-plan.ts",
    answer: "packages/ai/test/alibaba-token-plan-usage.test.ts",
    loginDirs: [
      { dir: AUTH_DIR, prefixes: ["alibaba-token-plan"] },
      { dir: OAUTH_DIR, prefixes: ["alibaba-token-plan"] },
    ],
  },
  {
    id: "synthetic",
    reader: "packages/ai/src/usage/synthetic.ts",
    answer: "packages/ai/test/synthetic-usage.test.ts",
    loginDirs: [{ dir: AUTH_DIR, prefixes: ["synthetic"] }],
  },
  {
    id: "umans",
    reader: "packages/ai/src/usage/umans.ts",
    answer: "packages/ai/test/umans-usage.test.ts",
    loginDirs: [{ dir: AUTH_DIR, prefixes: ["umans"] }],
  },
];

export type UpstreamPin = {
  readonly tag: string;
  readonly version: string;
  readonly commit: string;
  readonly released: string;
  readonly copies: Readonly<Record<string, string>>;
  readonly answers: Readonly<Record<string, string>>;
  readonly login: Readonly<Record<string, string>>;
};

export type FileChanges = { readonly changed: string[]; readonly added: string[]; readonly removed: string[] };

export type ProviderCheck = {
  readonly provider: string;
  readonly quota: FileChanges;
  readonly login: FileChanges;
  readonly answer: FileChanges;
};

export type UpstreamCheckResult = {
  readonly tag: string;
  readonly pin: UpstreamPin;
  readonly providers: readonly ProviderCheck[];
};

export type UpstreamMeta = { readonly tag: string; readonly commit: string; readonly released: string };

const transpiler = new Bun.Transpiler({ loader: "ts" });

export function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function sorted<T>(values: Iterable<T>): T[] {
  return [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function readPinFile(targetDir: string): UpstreamPin {
  const path = join(targetDir, PIN_FILENAME);
  if (!existsSync(path)) throw new Error(`pin not found: ${path}`);
  const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`invalid pin: ${path}`);
  const record = raw as Record<string, unknown>;
  for (const key of ["tag", "version", "commit", "released"] as const) {
    if (typeof record[key] !== "string" || record[key].length === 0) {
      throw new Error(`invalid pin field ${key} in ${path}`);
    }
  }
  const hashMap = (key: "copies" | "answers" | "login"): Record<string, string> => {
    const value = record[key];
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(`invalid pin field ${key} in ${path}`);
    }
    const out: Record<string, string> = {};
    for (const [name, hash] of Object.entries(value as Record<string, unknown>)) {
      if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) {
        throw new Error(`invalid ${key} hash for ${name} in ${path}`);
      }
      out[name] = hash;
    }
    return out;
  };
  const tag = record["tag"] as string;
  const version = record["version"] as string;
  if (tag !== `v${version}`) throw new Error(`pin tag ${tag} does not match version ${version}`);
  const released = record["released"] as string;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(released) || Number.isNaN(Date.parse(`${released}T00:00:00Z`))) {
    throw new Error(`invalid pin released date ${released}`);
  }
  return {
    tag,
    version,
    commit: record["commit"] as string,
    released,
    copies: hashMap("copies"),
    answers: hashMap("answers"),
    login: hashMap("login"),
  };
}

export function loadPin(targetDir = UPSTREAM_DIR): UpstreamPin {
  return readPinFile(targetDir);
}

export function pinAgeDays(pin: UpstreamPin, now = Date.now()): number {
  const releasedMs = Date.parse(`${pin.released}T00:00:00Z`);
  return Math.floor((now - releasedMs) / 86_400_000);
}

export function assertPinFresh(pin: UpstreamPin, now = Date.now()): number {
  const age = pinAgeDays(pin, now);
  if (age > MAX_PIN_AGE_DAYS) {
    throw new Error(`pin ${pin.tag} is ${age} days old (limit ${MAX_PIN_AGE_DAYS}); update to the newest release tag`);
  }
  return age;
}

function resolveRelativeFile(root: string, fromRel: string, spec: string): string | null {
  const base = resolve(root, dirname(fromRel), spec);
  const candidates = [base, `${base}.ts`, join(base, "index.ts"), `${base}.json`];
  if (spec.endsWith(".js")) candidates.unshift(`${base.slice(0, -3)}.ts`);
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      if (statSync(candidate).isFile()) return posix.normalize(candidate.slice(root.length + 1).split("\\").join("/"));
    } catch {
      // symlink without a target is not a resolvable file
    }
  }
  return null;
}

/** Follow relative imports from `entry` inside `root`; shim targets are skipped. */
export function collectClosure(root: string, entry: string): Set<string> {
  const files = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const rel = queue.pop()!;
    if (files.has(rel) || SHIM_SKIP_PATHS.has(rel)) continue;
    const abs = join(root, rel);
    if (!existsSync(abs)) continue;
    files.add(rel);
    if (!rel.endsWith(".ts")) continue;
    const source = readFileSync(abs, "utf8");
    for (const imported of transpiler.scanImports(source)) {
      if (!imported.path.startsWith(".")) continue;
      const target = resolveRelativeFile(root, rel, imported.path);
      if (target === null || SHIM_SKIP_PATHS.has(target)) continue;
      queue.push(target);
    }
  }
  return files;
}

function isLoginFileForProvider(provider: UpstreamProvider, rel: string): boolean {
  const dir = dirname(rel);
  const name = basename(rel);
  return provider.loginDirs.some(spec => spec.dir === dir && spec.prefixes.some(prefix => name.startsWith(prefix)));
}

export function loginFilesForProvider(upstreamRoot: string, provider: UpstreamProvider): string[] {
  const found = new Set<string>();
  for (const spec of provider.loginDirs) {
    const dirAbs = join(upstreamRoot, spec.dir);
    if (!existsSync(dirAbs)) continue;
    for (const entry of readdirSync(dirAbs, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      if (spec.prefixes.some(prefix => entry.name.startsWith(prefix))) {
        found.add(posix.join(spec.dir, entry.name));
      }
    }
  }
  return sorted(found);
}

export function collectCopies(upstreamRoot: string): string[] {
  const copies = new Set<string>();
  for (const provider of UPSTREAM_PROVIDERS) {
    const closure = collectClosure(upstreamRoot, provider.reader);
    if (closure.size === 0) throw new Error(`reader missing upstream: ${provider.reader}`);
    for (const rel of closure) copies.add(rel);
  }
  if (!existsSync(join(upstreamRoot, "LICENSE"))) throw new Error("upstream LICENSE missing");
  copies.add("LICENSE");
  return sorted(copies);
}

export function collectLoginFiles(upstreamRoot: string): string[] {
  const files = new Set<string>();
  for (const provider of UPSTREAM_PROVIDERS) {
    for (const rel of loginFilesForProvider(upstreamRoot, provider)) files.add(rel);
  }
  return sorted(files);
}

export function collectAnswers(): string[] {
  return sorted(new Set(UPSTREAM_PROVIDERS.map(provider => provider.answer)));
}

export function readUpstreamVersion(upstreamRoot: string): string {
  const packagePath = join(upstreamRoot, "packages/ai/package.json");
  if (!existsSync(packagePath)) throw new Error(`upstream package.json missing: ${packagePath}`);
  const parsed: unknown = JSON.parse(readFileSync(packagePath, "utf8"));
  if (!parsed || typeof parsed !== "object" || typeof (parsed as Record<string, unknown>)["version"] !== "string") {
    throw new Error("upstream package.json has no version");
  }
  return (parsed as Record<string, string>)["version"]!;
}

export type DesiredState = { readonly pin: UpstreamPin; readonly files: Map<string, Buffer> };

/** Build the complete next state (pin + every local mutable file) from an upstream checkout. */
export function buildDesiredState(upstreamRoot: string, meta: UpstreamMeta): DesiredState {
  const version = readUpstreamVersion(upstreamRoot);
  if (meta.tag !== `v${version}`) {
    throw new Error(`tag ${meta.tag} does not match upstream package version ${version}`);
  }
  const copyPaths = collectCopies(upstreamRoot);
  const answerPaths = collectAnswers();
  const loginPaths = collectLoginFiles(upstreamRoot);
  const copies: Record<string, string> = {};
  const answers: Record<string, string> = {};
  const login: Record<string, string> = {};
  const files = new Map<string, Buffer>();

  for (const rel of copyPaths) {
    const bytes = readFileSync(join(upstreamRoot, rel));
    copies[rel] = sha256(bytes);
    files.set(posix.join("copies", rel), bytes);
  }
  for (const rel of answerPaths) {
    const bytes = readFileSync(join(upstreamRoot, rel));
    answers[rel] = sha256(bytes);
    files.set(posix.join("answers", `${basename(rel)}.txt`), bytes);
  }
  for (const rel of loginPaths) {
    login[rel] = sha256(readFileSync(join(upstreamRoot, rel)));
  }

  const pin: UpstreamPin = {
    tag: meta.tag,
    version,
    commit: meta.commit,
    released: meta.released,
    copies,
    answers,
    login,
  };
  files.set(PIN_FILENAME, Buffer.from(`${JSON.stringify(pin, null, 2)}\n`));
  return { pin, files };
}

function answerLocalPath(rel: string): string {
  return posix.join("answers", `${basename(rel)}.txt`);
}

function walkMutable(targetDir: string): { files: Map<string, Buffer>; links: Map<string, string>; dirs: string[] } {
  const files = new Map<string, Buffer>();
  const links = new Map<string, string>();
  const dirs: string[] = [];
  const visit = (relDir: string): void => {
    const absDir = join(targetDir, relDir);
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    dirs.push(relDir);
    for (const entry of entries) {
      const rel = posix.join(relDir, entry.name);
      const abs = join(targetDir, rel);
      if (entry.isSymbolicLink()) {
        links.set(rel, readlinkSync(abs));
      } else if (entry.isDirectory()) {
        visit(rel);
      } else if (entry.isFile()) {
        files.set(rel, readFileSync(abs));
      }
    }
  };
  visit("copies");
  visit("answers");
  const pinPath = join(targetDir, PIN_FILENAME);
  if (existsSync(pinPath) && lstatSync(pinPath).isFile()) files.set(PIN_FILENAME, readFileSync(pinPath));
  return { files, links, dirs };
}

function sameBytes(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && a.equals(b);
}

function writeAtomic(dest: string, bytes: Buffer): void {
  mkdirSync(dirname(dest), { recursive: true });
  const tmp = join(dirname(dest), `.${basename(dest)}.sync-upstream-tmp-${process.pid}-${Date.now()}`);
  writeFileSync(tmp, bytes);
  try {
    renameSync(tmp, dest);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore cleanup failure; original error wins
    }
    throw error;
  }
}

function ensureShimLinks(targetDir: string): void {
  for (const link of SHIM_LINKS) {
    const dest = join(targetDir, "copies", link.rel);
    try {
      lstatSync(dest);
      continue;
    } catch {
      // create below
    }
    mkdirSync(dirname(dest), { recursive: true });
    symlinkSync(link.target, dest);
  }
}

function pruneEmptyDirs(targetDir: string): void {
  const prune = (relDir: string): boolean => {
    const absDir = join(targetDir, relDir);
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return false;
    }
    let empty = true;
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!prune(posix.join(relDir, entry.name))) empty = false;
      } else {
        empty = false;
      }
    }
    if (empty) {
      try {
        rmdirSync(absDir);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  };
  for (const root of ["copies", "answers"]) {
    for (const entry of readdirSync(join(targetDir, root), { withFileTypes: true })) {
      if (entry.isDirectory()) prune(posix.join(root, entry.name));
    }
  }
}

const PROTECTED_LINKS = new Set(SHIM_LINKS.map(link => posix.join("copies", link.rel)));

/** Commit a staged file map transactionally; on any error restore the complete previous state. */
export function commitDesiredState(targetDir: string, desiredFiles: Map<string, Buffer>): void {
  const before = walkMutable(targetDir);
  const written: string[] = [];
  const deleted: string[] = [];
  const tempPaths = new Set<string>();

  try {
    const order = [...desiredFiles.keys()].filter(rel => rel !== PIN_FILENAME).sort();
    const pinBytes = desiredFiles.get(PIN_FILENAME);
    if (pinBytes) order.push(PIN_FILENAME);

    for (const rel of order) {
      const bytes = desiredFiles.get(rel)!;
      const dest = join(targetDir, rel);
      let current: Buffer | undefined;
      try {
        if (lstatSync(dest).isFile()) current = readFileSync(dest);
      } catch {
        current = undefined;
      }
      if (current && sameBytes(current, bytes)) continue;
      mkdirSync(dirname(dest), { recursive: true });
      const tmp = join(dirname(dest), `.${basename(dest)}.sync-upstream-tmp-${process.pid}-${tempPaths.size}`);
      writeFileSync(tmp, bytes);
      tempPaths.add(tmp);
      try {
        renameSync(tmp, dest);
        tempPaths.delete(tmp);
      } catch (error) {
        try {
          unlinkSync(tmp);
        } catch {
          // best effort
        }
        tempPaths.delete(tmp);
        throw error;
      }
      written.push(rel);
    }

    const afterWrites = walkMutable(targetDir);
    for (const rel of sorted(afterWrites.files.keys())) {
      if (desiredFiles.has(rel) || PROTECTED_LINKS.has(rel)) continue;
      unlinkSync(join(targetDir, rel));
      deleted.push(rel);
    }
    for (const rel of sorted(afterWrites.links.keys())) {
      if (PROTECTED_LINKS.has(rel) || desiredFiles.has(rel)) continue;
      unlinkSync(join(targetDir, rel));
      deleted.push(rel);
    }
    pruneEmptyDirs(targetDir);
    ensureShimLinks(targetDir);
  } catch (error) {
    // Roll back every change attempted above.
    for (const tmp of tempPaths) {
      try {
        unlinkSync(tmp);
      } catch {
        // best effort
      }
    }
    try {
      for (const rel of written) {
        const dest = join(targetDir, rel);
        const original = before.files.get(rel);
        if (original) writeAtomic(dest, original);
        else if (before.links.has(rel)) {
          try {
            unlinkSync(dest);
          } catch {
            // ignore
          }
          mkdirSync(dirname(dest), { recursive: true });
          symlinkSync(before.links.get(rel)!, dest);
        } else {
          try {
            unlinkSync(dest);
          } catch {
            // ignore
          }
        }
      }
      for (const rel of deleted) {
        const dest = join(targetDir, rel);
        const original = before.files.get(rel);
        if (original) writeAtomic(dest, original);
        else if (before.links.has(rel)) {
          mkdirSync(dirname(dest), { recursive: true });
          symlinkSync(before.links.get(rel)!, dest);
        }
        const originalDir = before.dirs.find(dir => dir === rel);
        if (originalDir && !existsSync(join(targetDir, originalDir))) mkdirSync(join(targetDir, originalDir), { recursive: true });
      }
      // Restore files whose directories were recreated after pruning, and remove stray new files.
      const current = walkMutable(targetDir);
      for (const rel of current.files.keys()) {
        if (!before.files.has(rel) && !before.links.has(rel)) {
          try {
            unlinkSync(join(targetDir, rel));
          } catch {
            // ignore
          }
        }
      }
      for (const [rel, bytes] of before.files) {
        const dest = join(targetDir, rel);
        let currentBytes: Buffer | undefined;
        try {
          if (lstatSync(dest).isFile()) currentBytes = readFileSync(dest);
        } catch {
          currentBytes = undefined;
        }
        if (!currentBytes || !sameBytes(currentBytes, bytes)) {
          mkdirSync(dirname(dest), { recursive: true });
          writeFileSync(dest, bytes);
        }
      }
      for (const [rel, linkTarget] of before.links) {
        const dest = join(targetDir, rel);
        let same = false;
        try {
          same = lstatSync(dest).isSymbolicLink() && readlinkSync(dest) === linkTarget;
        } catch {
          same = false;
        }
        if (!same) {
          try {
            unlinkSync(dest);
          } catch {
            // ignore
          }
          mkdirSync(dirname(dest), { recursive: true });
          symlinkSync(linkTarget, dest);
        }
      }
    } catch (rollbackError) {
      throw new Error(`apply failed (${String(error)}) and rollback failed (${String(rollbackError)})`);
    }
    throw error;
  }
}

export type VerifyResult = { readonly copies: number; readonly answers: number; readonly pin: UpstreamPin };

/** G3: every copied file and answer must match its hash in the pin. */
export function verifyPinnedCopies(targetDir = UPSTREAM_DIR): VerifyResult {
  const pin = readPinFile(targetDir);
  const copiesDir = join(targetDir, "copies");
  const answersDir = join(targetDir, "answers");
  for (const [rel, expected] of Object.entries(pin.copies)) {
    const local = join(copiesDir, rel);
    if (!existsSync(local)) throw new Error(`pinned copy missing: ${rel}`);
    const actual = sha256(readFileSync(local));
    if (actual !== expected) throw new Error(`copy hash mismatch for ${rel}: pin ${expected}, local ${actual}`);
  }
  const seenCopies = new Set<string>();
  const walk = (relDir: string): void => {
    const absDir = join(copiesDir, relDir);
    if (!existsSync(absDir)) return;
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      const rel = relDir ? posix.join(relDir, entry.name) : entry.name;
      if (entry.isSymbolicLink()) {
        if (!PROTECTED_LINKS.has(posix.join("copies", rel))) throw new Error(`unexpected symlink in copies: ${rel}`);
        continue;
      }
      if (entry.isDirectory()) walk(rel);
      else if (entry.isFile()) {
        seenCopies.add(rel);
        if (!(rel in pin.copies)) throw new Error(`unpinned file in copies: ${rel}`);
      }
    }
  };
  walk("");
  for (const rel of Object.keys(pin.copies)) {
    if (!seenCopies.has(rel)) throw new Error(`pinned copy not found on disk: ${rel}`);
  }
  for (const [rel, expected] of Object.entries(pin.answers)) {
    const local = join(answersDir, `${basename(rel)}.txt`);
    if (!existsSync(local)) throw new Error(`pinned answer missing: ${rel}`);
    const actual = sha256(readFileSync(local));
    if (actual !== expected) throw new Error(`answer hash mismatch for ${rel}: pin ${expected}, local ${actual}`);
  }
  const seenAnswers = new Set<string>();
  if (existsSync(answersDir)) {
    for (const entry of readdirSync(answersDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      seenAnswers.add(entry.name);
      const match = Object.keys(pin.answers).find(rel => `${basename(rel)}.txt` === entry.name);
      if (!match) throw new Error(`unpinned answer file: ${entry.name}`);
    }
  }
  for (const rel of Object.keys(pin.answers)) {
    if (!seenAnswers.has(`${basename(rel)}.txt`)) throw new Error(`pinned answer not found on disk: ${rel}`);
  }
  return { copies: Object.keys(pin.copies).length, answers: Object.keys(pin.answers).length, pin };
}

function emptyChanges(): FileChanges {
  return { changed: [], added: [], removed: [] };
}

function compareSets(
  pinned: ReadonlySet<string>,
  upstream: ReadonlySet<string>,
  pinnedHash: (rel: string) => string | undefined,
  upstreamHash: (rel: string) => string | undefined,
): FileChanges {
  const changed: string[] = [];
  const added: string[] = [];
  const removed: string[] = [];
  for (const rel of sorted(new Set([...pinned, ...upstream]))) {
    const inPinned = pinned.has(rel);
    const inUpstream = upstream.has(rel);
    if (inPinned && !inUpstream) removed.push(rel);
    else if (!inPinned && inUpstream) added.push(rel);
    else if (inPinned && inUpstream) {
      const a = pinnedHash(rel);
      const b = upstreamHash(rel);
      if (a !== undefined && b !== undefined && a !== b) changed.push(rel);
    }
  }
  return { changed, added, removed };
}

/** Compare the pinned copies/tests/login files with an upstream checkout at `upstreamRoot`. */
export function checkAgainstRoot(targetDir: string, upstreamRoot: string, tag: string): UpstreamCheckResult {
  const pin = readPinFile(targetDir);
  const copiesRoot = join(targetDir, "copies");
  const upstreamHash = (rel: string): string | undefined => {
    const abs = join(upstreamRoot, rel);
    if (!existsSync(abs)) return undefined;
    try {
      return sha256(readFileSync(abs));
    } catch {
      return undefined;
    }
  };
  const pinnedCopyHash = (rel: string): string | undefined => pin.copies[rel] ?? pin.login[rel];

  const providers: ProviderCheck[] = [];
  for (const provider of UPSTREAM_PROVIDERS) {
    const pinnedClosure = new Set(
      [...collectClosure(copiesRoot, provider.reader)].filter(rel => !isLoginFileForProvider(provider, rel)),
    );
    const upstreamClosure = new Set(
      [...collectClosure(upstreamRoot, provider.reader)].filter(rel => !isLoginFileForProvider(provider, rel)),
    );
    const quota = compareSets(
      pinnedClosure,
      upstreamClosure,
      rel => pinnedCopyHash(rel),
      upstreamHash,
    );

    const pinnedLogin = new Set(
      Object.keys(pin.login).filter(rel => isLoginFileForProvider(provider, rel)),
    );
    const upstreamLogin = new Set(loginFilesForProvider(upstreamRoot, provider));
    const login = compareSets(
      pinnedLogin,
      upstreamLogin,
      rel => pin.login[rel],
      upstreamHash,
    );

    const answer = emptyChanges();
    const pinnedAnswerHash = pin.answers[provider.answer];
    const upstreamAnswerHash = upstreamHash(provider.answer);
    if (pinnedAnswerHash === undefined && upstreamAnswerHash !== undefined) answer.added.push(provider.answer);
    else if (pinnedAnswerHash !== undefined && upstreamAnswerHash === undefined) answer.removed.push(provider.answer);
    else if (pinnedAnswerHash !== undefined && upstreamAnswerHash !== undefined && pinnedAnswerHash !== upstreamAnswerHash) {
      answer.changed.push(provider.answer);
    }
    providers.push({ provider: provider.id, quota, login, answer });
  }
  return { tag, pin, providers };
}

function formatChanges(changes: FileChanges): string {
  const parts: string[] = [];
  if (changes.changed.length > 0) parts.push(`changed ${changes.changed.join(", ")}`);
  if (changes.added.length > 0) parts.push(`added ${changes.added.join(", ")}`);
  if (changes.removed.length > 0) parts.push(`removed ${changes.removed.join(", ")}`);
  return parts.length > 0 ? parts.join("; ") : "unchanged";
}

export function formatCheckResult(result: UpstreamCheckResult): string {
  const lines = [`upstream check ${result.tag} (pinned ${result.pin.tag})`];
  for (const provider of result.providers) {
    lines.push(provider.provider);
    lines.push(`  quota: ${formatChanges(provider.quota)}`);
    lines.push(`  login: ${formatChanges(provider.login)}`);
    lines.push(`  answer: ${formatChanges(provider.answer)}`);
  }
  return `${lines.join("\n")}\n`;
}

export function resolveGitMeta(upstreamRoot: string, tag: string): UpstreamMeta {
  const head = spawnSync("git", ["-C", upstreamRoot, "rev-parse", "HEAD"], { encoding: "utf8" });
  if (head.status !== 0) throw new Error(`unable to resolve upstream HEAD: ${head.stderr}`);
  const date = spawnSync("git", ["-C", upstreamRoot, "log", "-1", "--format=%cs"], { encoding: "utf8" });
  if (date.status !== 0) throw new Error(`unable to resolve upstream commit date: ${date.stderr}`);
  return { tag, commit: head.stdout.trim(), released: date.stdout.trim() };
}

export type ApplyOptions = {
  readonly tag: string;
  readonly upstreamRoot: string;
  readonly commit: string;
  readonly released: string;
  readonly targetDir?: string;
};

export type ApplyResult = {
  readonly pin: UpstreamPin;
  readonly copiedFiles: number;
  readonly answers: number;
  readonly loginFiles: number;
};

/** G2: stage everything, then commit copies, upstream test answers, licence text and pin together. */
export function applyUpstream(options: ApplyOptions): ApplyResult {
  const targetDir = options.targetDir ?? UPSTREAM_DIR;
  const desired = buildDesiredState(options.upstreamRoot, {
    tag: options.tag,
    commit: options.commit,
    released: options.released,
  });
  // Everything is already in memory and hashed before the target is touched.
  for (const [rel, expected] of Object.entries(desired.pin.copies)) {
    const bytes = desired.files.get(posix.join("copies", rel));
    if (!bytes || sha256(bytes) !== expected) throw new Error(`staged copy hash mismatch for ${rel}`);
  }
  for (const [rel, expected] of Object.entries(desired.pin.answers)) {
    const bytes = desired.files.get(answerLocalPath(rel));
    if (!bytes || sha256(bytes) !== expected) throw new Error(`staged answer hash mismatch for ${rel}`);
  }
  commitDesiredState(targetDir, desired.files);
  return {
    pin: desired.pin,
    copiedFiles: Object.keys(desired.pin.copies).length,
    answers: Object.keys(desired.pin.answers).length,
    loginFiles: Object.keys(desired.pin.login).length,
  };
}

export type ClonedUpstream = { readonly root: string; readonly cleanup: () => void };

export function cloneUpstreamTag(tag: string): ClonedUpstream {
  if (!/^v\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(tag)) throw new Error(`invalid release tag: ${tag}`);
  const tempRoot = mkdtempSync(join(tmpdir(), "sync-upstream-"));
  const root = join(tempRoot, "repo");
  const cleanup = (): void => {
    rmSync(tempRoot, { recursive: true, force: true });
  };
  const clone = spawnSync(
    "git",
    ["clone", "--depth", "1", "--branch", tag, "--no-tags", UPSTREAM_REPO_URL, root],
    { encoding: "utf8" },
  );
  if (clone.status !== 0) {
    const detail = `${clone.stderr ?? ""}${clone.error ? String(clone.error) : ""}`.trim();
    cleanup();
    throw new Error(`unable to clone upstream tag ${tag}: ${detail}`);
  }
  return { root, cleanup };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flagValue = (name: string): string | undefined => {
    const index = args.indexOf(name);
    if (index === -1) return undefined;
    return args[index + 1];
  };
  try {
    if (args.includes("--verify")) {
      const verified = verifyPinnedCopies();
      const age = assertPinFresh(verified.pin);
      console.log(
        `verified ${verified.copies} copied files and ${verified.answers} answers at ${verified.pin.tag} (${verified.pin.commit}); pin age ${age} day(s)`,
      );
    } else if (args.includes("--check")) {
      const tag = flagValue("--check");
      if (!tag) throw new Error("--check needs a release tag");
      verifyPinnedCopies();
      const clone = cloneUpstreamTag(tag);
      try {
        const meta = resolveGitMeta(clone.root, tag);
        const result = checkAgainstRoot(UPSTREAM_DIR, clone.root, meta.tag);
        process.stdout.write(formatCheckResult(result));
      } finally {
        clone.cleanup();
      }
    } else if (args.includes("--apply")) {
      const tag = flagValue("--apply");
      if (!tag) throw new Error("--apply needs a release tag");
      const clone = cloneUpstreamTag(tag);
      try {
        const meta = resolveGitMeta(clone.root, tag);
        const result = applyUpstream({
          tag: meta.tag,
          upstreamRoot: clone.root,
          commit: meta.commit,
          released: meta.released,
        });
        console.log(
          `applied ${result.pin.tag} (${result.pin.commit}): ${result.copiedFiles} copies, ${result.answers} answers, ${result.loginFiles} login files`,
        );
      } finally {
        clone.cleanup();
      }
    } else {
      console.error("usage: bun scripts/sync-upstream.ts --check <tag> | --apply <tag> | --verify");
      process.exitCode = 2;
    }
  } catch (error) {
    console.error(`sync-upstream failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
