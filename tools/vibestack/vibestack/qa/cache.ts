import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { located, readSpecs, specFiles, type Spec } from "../parse.ts";
import { dependencies } from "../review.ts";
import { writeWhole } from "../run.ts";
import { fileDigestIfExists, findGitTopLevel } from "../util.ts";
import { discoverStories, findStories, type QaStory } from "./stories.ts";

export const QA_SCHEMA_VERSION = 1 as const;
export const QA_CACHE_DIR = ".cache/qa";
export const QA_RECEIPTS_FILE = ".cache/qa/receipts.json";
export const DEFAULT_EMULATOR_MANIFEST = "emulators/manifest.json";

export type QaReceiptStatus = "pass" | "fail";
export type QaStoryPlanStatus = "cached" | "stale" | "failed" | "new" | "uncovered";

export interface QaReceipt {
  storyId: string;
  fingerprint: string;
  status: QaReceiptStatus;
  recordedAt: string;
  branch: string;
  durationMs?: number;
  testFiles?: string[];
  evidenceDir?: string;
  note?: string;
}

export interface QaReceiptStore {
  version: typeof QA_SCHEMA_VERSION;
  defaultBranch: string;
  branches: Record<string, Record<string, QaReceipt>>;
}

/** Per-call memoization state shared across stories in `planQa` (zero behavioral change). */
export interface QaFingerprintMemo {
  readonly root?: string;
  readonly specs?: readonly Spec[];
  readonly specsByFile: Map<string, Spec>;
  readonly ownerRulesBySpec: Map<string, Map<string, Spec["rules"][number]>>;
  readonly fileExists: Map<string, boolean>;
  readonly realPaths: Map<string, string | null>;
  readonly directImports: Map<string, readonly string[]>;
  readonly closures: Map<string, { files: readonly string[]; codeChunk: string }>;
  readonly fileDigests: Map<string, string>;
  readonly emulators: Map<string, {
    files: readonly string[];
    chunk: string;
  }>;
}

/** Create a fresh per-call memoization context for fingerprinting many stories against one snapshot. */
export function createQaFingerprintMemo(specs?: readonly Spec[], root?: string): QaFingerprintMemo {
  const specsByFile = new Map<string, Spec>();
  if (specs) {
    for (const spec of specs) specsByFile.set(spec.file, spec);
  }
  return {
    ...(root ? { root: fs.realpathSync(path.resolve(root)) } : {}),
    specs,
    specsByFile,
    ownerRulesBySpec: new Map(),
    fileExists: new Map(),
    realPaths: new Map(),
    directImports: new Map(),
    closures: new Map(),
    fileDigests: new Map(),
    emulators: new Map(),
  };
}

export interface StoryFingerprintOptions {
  /** Maximum local relative import hops from citing files (default: 4). */
  maxImportDepth?: number;
  /** Path to emulator manifest relative to root (default: `emulators/manifest.json`). */
  emulatorManifest?: string;
  /** Optional pre-parsed specs to avoid reparsing when planning many stories. */
  specs?: readonly Spec[];
  /** Optional per-call memoization cache shared across stories in a single `planQa` pass. */
  memo?: QaFingerprintMemo;
}

export interface StoryFingerprintResult {
  fingerprint: string;
  /** All files in the story's local source/test/QA import closure (POSIX relative to root). */
  closureFiles: string[];
  /** Emulator manifest + referenced emulator files included in the fingerprint. */
  emulatorFiles: string[];
  /** Complete set of repo-relative files whose edits affect this story. */
  trackedFiles: string[];
}

export interface QaPlanOptions {
  changed?: boolean;
  base?: string;
  story?: string;
  all?: boolean;
  branch?: string;
  emulatorManifest?: string;
  maxImportDepth?: number;
}

export interface QaPlanEntry {
  story: QaStory;
  status: QaStoryPlanStatus;
  selected: boolean;
  fingerprint: string;
  closureFiles: string[];
  emulatorFiles: string[];
  trackedFiles: string[];
  changedFiles: string[];
  receipt?: QaReceipt;
  reason: string;
}

export interface QaPlan {
  root: string;
  branch: string;
  defaultBranch: string;
  changedFiles: string[];
  unmappedChangedFiles: string[];
  stories: QaPlanEntry[];
  selectedStories: QaPlanEntry[];
  selectedTestFiles: string[];
  summary: {
    total: number;
    cached: number;
    stale: number;
    failed: number;
    new: number;
    uncovered: number;
    selected: number;
  };
}

export interface RecordQaReceiptInput {
  storyId: string;
  fingerprint: string;
  status: QaReceiptStatus;
  durationMs?: number;
  testFiles?: string[];
  evidenceDir?: string;
  note?: string;
  branch?: string;
}

const IMPORT_SUFFIXES = [
  "",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".vibe",
  ".vibex",
  ".json",
  ".css",
  "/index.ts",
  "/index.tsx",
  "/index.js",
  "/index.vibe",
];

const RELATIVE_FROM_IMPORT_RE = /\b(?:import|export)\s+(?:type\s+)?[^;"'=(]*?\s+from\s+(["'])(\.\.?\/[^"'\r\n]+)\1/g;
const RELATIVE_SIDE_EFFECT_IMPORT_RE = /\bimport\s+(["'])(\.\.?\/[^"'\r\n]+)\1/g;
const RELATIVE_CALL_IMPORT_RE = /\b(?:import|require)\s*\(\s*(["'])(\.\.?\/[^"'\r\n]+)\1/g;
const SCANNABLE_CODE_FILE = /\.(?:[cm]?[jt]sx?|vibex?)$/;
const IGNORED_UNMAPPED = /^(?:\.cache\/|\.spec-cache\/|\.studio\/|gen\/|spec\/lock\.json$|pnpm-lock\.yaml$|package-lock\.json$|yarn\.lock$|\.gitignore$)/;

function toPosix(rel: string): string {
  return rel.split(path.sep).join("/");
}

function isFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function resolveGitDir(gitTop: string): string | undefined {
  const dotGit = path.join(gitTop, ".git");
  const stat = fs.lstatSync(dotGit, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (stat.isDirectory()) return dotGit;
  if (stat.isFile()) {
    try {
      const content = fs.readFileSync(dotGit, "utf8").trim();
      const match = /^gitdir:\s*(.+)$/.exec(content);
      if (match) return path.resolve(gitTop, match[1].trim());
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function resolveGitCommonDir(gitDir: string): string {
  const commonFile = path.join(gitDir, "commondir");
  if (isFile(commonFile)) {
    try {
      return path.resolve(gitDir, fs.readFileSync(commonFile, "utf8").trim());
    } catch {
      return gitDir;
    }
  }
  return gitDir;
}

function gitRun(cwd: string, args: string[]): string | undefined {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 1 << 24 });
  if (res.error || res.status !== 0) return undefined;
  return res.stdout;
}

function envBranchFallback(): string {
  const candidate =
    process.env.VIBESTACK_REMOTE_BRANCH?.trim()
    || process.env.GITHUB_HEAD_REF?.trim()
    || process.env.GITHUB_REF_NAME?.trim();
  return candidate || "default";
}

/** Current git branch name, falling back to remote/CI env vars or `"default"` when outside a git repo or detached. */
export function getCurrentBranch(root: string): string {
  const gitTop = findGitTopLevel(root);
  if (!gitTop) return envBranchFallback();
  const gitDir = resolveGitDir(gitTop);
  if (gitDir) {
    const headFile = path.join(gitDir, "HEAD");
    if (isFile(headFile)) {
      try {
        const head = fs.readFileSync(headFile, "utf8").trim();
        if (head.startsWith("ref: refs/heads/")) return head.slice("ref: refs/heads/".length);
        return envBranchFallback();
      } catch { /* fall through to git CLI */ }
    }
  }
  const out = gitRun(gitTop, ["rev-parse", "--abbrev-ref", "HEAD"])?.trim();
  if (!out || out === "HEAD") return envBranchFallback();
  return out;
}

/** Detect the repository's default branch (`main`/`master`/origin HEAD), falling back to `"main"`. */
export function getDefaultBranch(root: string): string {
  const gitTop = findGitTopLevel(root);
  if (!gitTop) return "main";
  const gitDir = resolveGitDir(gitTop);
  const commonDir = gitDir ? resolveGitCommonDir(gitDir) : undefined;
  if (commonDir) {
    const originHead = path.join(commonDir, "refs", "remotes", "origin", "HEAD");
    if (isFile(originHead)) {
      try {
        const ref = fs.readFileSync(originHead, "utf8").trim();
        const match = /^ref:\s*refs\/remotes\/[^/]+\/(.+)$/.exec(ref);
        if (match) return match[1];
      } catch {
      }
    }
  }
  const originSymRef = gitRun(gitTop, ["symbolic-ref", "refs/remotes/origin/HEAD"])?.trim();
  if (originSymRef) {
    const match = /^refs\/remotes\/[^/]+\/(.+)$/.exec(originSymRef);
    if (match) return match[1];
  }
  const candidates = ["main", "master", "develop"];
  if (commonDir) {
    for (const candidate of candidates) {
      if (isFile(path.join(commonDir, "refs", "heads", candidate))) return candidate;
    }
    const packedRefs = path.join(commonDir, "packed-refs");
    if (isFile(packedRefs)) {
      try {
        const text = fs.readFileSync(packedRefs, "utf8");
        for (const candidate of candidates) {
          if (text.includes(` refs/heads/${candidate}\n`) || text.endsWith(` refs/heads/${candidate}`)) {
            return candidate;
          }
        }
      } catch {
      }
    }
  }
  const current = getCurrentBranch(root);
  return current === "default" ? "main" : current;
}

/**
 * Inspect git status/diff (staged, unstaged, untracked, and optional `baseRef...HEAD`).
 * Returns an empty list cleanly when `root` is not inside a git repository.
 */
export function getChangedFiles(root: string, baseRef?: string): string[] {
  const resolvedRoot = fs.realpathSync(path.resolve(root));
  const gitTop = findGitTopLevel(resolvedRoot);
  if (!gitTop) return [];

  const changed = new Set<string>();
  const addPath = (entry: string) => {
    if (!entry) return;
    const abs = path.resolve(gitTop, entry);
    const rel = toPosix(path.relative(resolvedRoot, abs));
    if (!rel || rel === "." || rel.startsWith("../") || path.isAbsolute(rel)) return;
    if (rel.startsWith(".cache/") || rel.startsWith(".spec-cache/")) return;
    changed.add(rel);
  };

  // Single git status invocation captures staged, unstaged, and untracked non-ignored files.
  const statusOut = gitRun(gitTop, ["status", "--porcelain=v1", "-z", "-uall"]);
  if (statusOut) {
    const tokens = statusOut.split("\0");
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (!token || token.length < 4) continue;
      const x = token[0];
      const y = token[1];
      addPath(token.slice(3));
      if (x === "R" || x === "C" || y === "R" || y === "C") {
        const orig = tokens[++i];
        if (orig) addPath(orig);
      }
    }
  }

  if (baseRef) {
    const diffOut = gitRun(gitTop, ["diff", "--name-only", "-z", `${baseRef}...HEAD`])
      ?? gitRun(gitTop, ["diff", "--name-only", "-z", `${baseRef}..HEAD`]);
    if (diffOut) {
      for (const entry of diffOut.split("\0")) addPath(entry);
    }
  }

  return [...changed].sort();
}

function isFileMemo(filePath: string, memo: QaFingerprintMemo): boolean {
  const cached = memo.fileExists.get(filePath);
  if (cached !== undefined) return cached;
  const result = isFile(filePath);
  memo.fileExists.set(filePath, result);
  return result;
}

function realPathMemo(filePath: string, memo: QaFingerprintMemo): string | null {
  const cached = memo.realPaths.get(filePath);
  if (cached !== undefined) return cached;
  let result: string | null;
  try {
    result = fs.realpathSync(filePath);
  } catch {
    result = null;
  }
  memo.realPaths.set(filePath, result);
  return result;
}

function fileDigestMemo(absPath: string, memo: QaFingerprintMemo): string {
  const cached = memo.fileDigests.get(absPath);
  if (cached !== undefined) return cached;
  const digest = fileDigestIfExists(absPath);
  memo.fileDigests.set(absPath, digest);
  return digest;
}

function resolveLocalImport(root: string, fromAbs: string, specifier: string, memo: QaFingerprintMemo): string | undefined {
  const cleanSpec = specifier.split(/[?#]/, 1)[0];
  const candidateBase = path.resolve(path.dirname(fromAbs), cleanSpec);
  const tryCandidates: string[] = [];

  if (isFileMemo(candidateBase, memo)) {
    tryCandidates.push(candidateBase);
  } else {
    const jsSwap = /\.([cm]?)js(x?)$/.exec(candidateBase);
    if (jsSwap) {
      const prefix = candidateBase.slice(0, jsSwap.index);
      const kind = jsSwap[1];
      const jsx = jsSwap[2];
      if (jsx) {
        tryCandidates.push(`${prefix}.${kind}tsx`, `${prefix}.vibex`);
      } else if (kind) {
        tryCandidates.push(`${prefix}.${kind}ts`);
      } else {
        tryCandidates.push(`${prefix}.ts`, `${prefix}.tsx`, `${prefix}.vibe`, `${prefix}.vibex`);
      }
    }
    for (const suffix of IMPORT_SUFFIXES) {
      if (suffix) tryCandidates.push(candidateBase + suffix);
    }
  }

  for (const candidate of tryCandidates) {
    if (!isFileMemo(candidate, memo)) continue;
    const real = realPathMemo(candidate, memo);
    if (real === null) continue;
    const rel = toPosix(path.relative(root, real));
    if (!rel || rel.startsWith("../") || path.isAbsolute(rel)) continue;
    if (rel.includes("/node_modules/") || rel.startsWith("node_modules/")) continue;
    if (rel.startsWith(".cache/") || rel.startsWith(".spec-cache/")) continue;
    return rel;
  }

  return undefined;
}

function directImportsOf(root: string, file: string, memo: QaFingerprintMemo): readonly string[] {
  const cached = memo.directImports.get(file);
  if (cached !== undefined) return cached;
  if (!SCANNABLE_CODE_FILE.test(file)) {
    memo.directImports.set(file, []);
    return [];
  }
  const abs = path.join(root, file);
  if (!isFileMemo(abs, memo)) {
    memo.directImports.set(file, []);
    return [];
  }
  let buf: Buffer;
  try {
    buf = fs.readFileSync(abs);
  } catch {
    memo.directImports.set(file, []);
    return [];
  }
  if (!memo.fileDigests.has(abs)) {
    memo.fileDigests.set(abs, createHash("sha256").update(buf).digest("hex"));
  }
  const text = buf.toString("utf8");
  const found = new Set<string>();
  for (const pattern of [RELATIVE_FROM_IMPORT_RE, RELATIVE_SIDE_EFFECT_IMPORT_RE, RELATIVE_CALL_IMPORT_RE]) {
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      const target = resolveLocalImport(root, abs, match[2], memo);
      if (target) found.add(target);
    }
  }
  const result = [...found];
  memo.directImports.set(file, result);
  return result;
}

function collectImportClosure(
  root: string,
  seedFiles: readonly string[],
  maxDepth: number,
  memo: QaFingerprintMemo,
): { files: readonly string[]; codeChunk: string } {
  const canonicalSeeds = [...new Set(seedFiles.map((raw) => raw.replaceAll("\\", "/")))].sort();
  const seedKey = `${maxDepth}\0${canonicalSeeds.join("\0")}`;
  const cached = memo.closures.get(seedKey);
  if (cached !== undefined) return cached;

  const visited = new Set<string>();
  const queue: { file: string; depth: number }[] = [];

  for (const file of canonicalSeeds) {
    visited.add(file);
    queue.push({ file, depth: 0 });
  }

  for (let i = 0; i < queue.length; i++) {
    const { file, depth } = queue[i];
    if (depth >= maxDepth) continue;
    for (const target of directImportsOf(root, file, memo)) {
      if (!visited.has(target)) {
        visited.add(target);
        queue.push({ file: target, depth: depth + 1 });
      }
    }
  }

  const files = [...visited].sort();
  let codeChunk = "";
  for (const file of files) {
    codeChunk += `\0CODE\0${file}\0${fileDigestMemo(path.join(root, file), memo)}`;
  }
  const entry = { files, codeChunk };
  memo.closures.set(seedKey, entry);
  return entry;
}

function collectEmulatorFilesWithChunk(
  root: string,
  manifestRelPath: string,
  memo: QaFingerprintMemo,
): { files: readonly string[]; chunk: string } {
  const normalized = manifestRelPath.replaceAll("\\", "/");
  const cached = memo.emulators.get(normalized);
  if (cached !== undefined) return cached;

  const absManifest = path.join(root, normalized);
  if (!isFileMemo(absManifest, memo)) {
    const empty = { files: [] as readonly string[], chunk: "" };
    memo.emulators.set(normalized, empty);
    return empty;
  }

  const files = new Set<string>([normalized]);
  try {
    const raw = JSON.parse(fs.readFileSync(absManifest, "utf8")) as unknown;
    const entries = raw && typeof raw === "object"
      ? Array.isArray((raw as { entries?: unknown }).entries)
        ? (raw as { entries: unknown[] }).entries
        : Array.isArray((raw as { emulators?: unknown }).emulators)
          ? (raw as { emulators: unknown[] }).emulators
          : Array.isArray((raw as { services?: unknown }).services)
            ? (raw as { services: unknown[] }).services
            : Array.isArray(raw)
              ? raw
              : []
      : [];
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") continue;
      const list = (entry as { files?: unknown }).files;
      if (!Array.isArray(list)) continue;
      for (const file of list) {
        if (typeof file !== "string" || !file.trim()) continue;
        const clean = file.replaceAll("\\", "/").replace(/^\.\//, "");
        if (!clean.startsWith("../") && !path.isAbsolute(clean)) files.add(clean);
      }
    }
  } catch {
    // Still hash the raw manifest bytes even if malformed so fixing it invalidates cache.
  }

  const sorted = [...files].sort();
  let chunk = "";
  for (const file of sorted) {
    chunk += `\0EMULATOR\0${file}\0${fileDigestMemo(path.join(root, file), memo)}`;
  }
  const computed = { files: sorted, chunk };
  memo.emulators.set(normalized, computed);
  return computed;
}

/**
 * Compute a content-addressed SHA-256 fingerprint for a single story over:
 * - QA schema version,
 * - Story prose, rules under the story, rule dependencies in shared domain/imported specs, and imported spec files,
 * - Citing `src/`, `test/`, and `qa/` files plus their local relative imports,
 * - `emulators/manifest.json` and its referenced emulator files (if present).
 */
export function computeStoryFingerprint(
  root: string,
  story: QaStory,
  options: StoryFingerprintOptions = {},
): StoryFingerprintResult {
  const resolvedRoot = options.memo?.root ?? fs.realpathSync(path.resolve(root));
  const maxDepth = options.maxImportDepth ?? 4;
  const manifestPath = options.emulatorManifest ?? DEFAULT_EMULATOR_MANIFEST;
  const specs = options.specs ?? options.memo?.specs ?? (specFiles(resolvedRoot).length ? readSpecs(resolvedRoot) : []);
  const memo = options.memo ?? createQaFingerprintMemo(specs, resolvedRoot);
  if (memo.specsByFile.size === 0 && specs.length > 0) {
    for (const spec of specs) memo.specsByFile.set(spec.file, spec);
  }

  const seedFiles = [...story.srcFiles, ...story.testFiles, ...story.qaFiles];
  const closure = collectImportClosure(resolvedRoot, seedFiles, maxDepth, memo);
  const emulatorData = collectEmulatorFilesWithChunk(resolvedRoot, manifestPath, memo);

  const hash = createHash("sha256");
  hash.update(JSON.stringify(["vibestack-qa-v1", QA_SCHEMA_VERSION, story.id, story.spec, story.title]));
  hash.update("\0PROSE\0");
  hash.update(story.prose.replace(/\r\n/g, "\n").trim());

  const sortedRules = [...story.rules].sort((a, b) => a.key.localeCompare(b.key));
  for (const rule of sortedRules) {
    hash.update("\0RULE\0");
    hash.update(JSON.stringify([rule.key, rule.prose.replace(/\r\n/g, "\n").trim(), rule.code.replace(/\r\n/g, "\n").trim()]));
  }

  // Include rules from shared sections (e.g. `## Domain`) that this story's rules rely on,
  // without pulling in unrelated sibling stories in the same spec file.
  const ownerSpec = memo.specsByFile.get(story.spec);
  if (ownerSpec && sortedRules.length) {
    let ownerRulesByKey = memo.ownerRulesBySpec.get(story.spec);
    if (!ownerRulesByKey) {
      ownerRulesByKey = new Map(ownerSpec.rules.map((r) => [r.key, r]));
      memo.ownerRulesBySpec.set(story.spec, ownerRulesByKey);
    }
    const depMap = new Map<string, string>();
    for (const rule of sortedRules) {
      const canonicalRule = ownerRulesByKey.get(rule.key) ?? rule;
      for (const dep of dependencies(ownerSpec, canonicalRule, specs)) {
        const key = `${dep.spec.file}\0${dep.rule.key}`;
        if (!depMap.has(key)) depMap.set(key, dep.rule.code.replace(/\r\n/g, "\n").trim());
      }
    }
    for (const [depKey, depCode] of [...depMap.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      hash.update("\0RULE_DEP\0");
      hash.update(JSON.stringify([depKey, depCode]));
    }
  }

  for (const importedSpec of story.importedSpecs) {
    const abs = located(resolvedRoot, importedSpec);
    hash.update("\0IMPORT_SPEC\0");
    hash.update(`${importedSpec}\0${fileDigestMemo(abs, memo)}`);
  }

  if (closure.codeChunk) hash.update(closure.codeChunk);
  if (emulatorData.chunk) hash.update(emulatorData.chunk);

  const closureFiles = [...closure.files];
  const emulatorFiles = [...emulatorData.files];
  const trackedSet = new Set<string>([
    story.spec,
    ...story.importedSpecs.filter((f) => !f.startsWith("std/")),
    ...closureFiles,
    ...emulatorFiles,
  ]);

  return {
    fingerprint: hash.digest("hex"),
    closureFiles,
    emulatorFiles,
    trackedFiles: [...trackedSet].sort(),
  };
}

function receiptsPath(root: string): string {
  return path.join(path.resolve(root), QA_RECEIPTS_FILE);
}

function emptyStore(defaultBranch: string): QaReceiptStore {
  return {
    version: QA_SCHEMA_VERSION,
    defaultBranch,
    branches: {},
  };
}

/** Read `.cache/qa/receipts.json`, returning an empty versioned store if absent or invalid. */
export function readQaReceipts(root: string): QaReceiptStore {
  const defaultBranch = getDefaultBranch(root);
  const file = receiptsPath(root);
  if (!fs.existsSync(file)) return emptyStore(defaultBranch);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (
      !parsed
      || typeof parsed !== "object"
      || (parsed as { version?: unknown }).version !== QA_SCHEMA_VERSION
      || typeof (parsed as { branches?: unknown }).branches !== "object"
      || (parsed as { branches?: unknown }).branches === null
    ) {
      return emptyStore(defaultBranch);
    }
    const store = parsed as QaReceiptStore;
    return {
      version: QA_SCHEMA_VERSION,
      defaultBranch: typeof store.defaultBranch === "string" && store.defaultBranch ? store.defaultBranch : defaultBranch,
      branches: store.branches,
    };
  } catch {
    return emptyStore(defaultBranch);
  }
}

function lookupReceipt(store: QaReceiptStore, storyId: string, branch: string): QaReceipt | undefined {
  const exact = store.branches[branch]?.[storyId];
  if (exact) return exact;
  if (branch !== store.defaultBranch) {
    const fallback = store.branches[store.defaultBranch]?.[storyId];
    if (fallback) return fallback;
  }
  return undefined;
}

/** Record a story's QA pass/fail receipt in `.cache/qa/receipts.json`. */
export function recordQaReceipt(root: string, input: RecordQaReceiptInput): QaReceipt {
  const resolvedRoot = path.resolve(root);
  const store = readQaReceipts(resolvedRoot);
  const branch = input.branch?.trim() || getCurrentBranch(resolvedRoot);
  const receipt: QaReceipt = {
    storyId: input.storyId,
    fingerprint: input.fingerprint,
    status: input.status,
    recordedAt: new Date().toISOString(),
    branch,
    ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
    ...(input.testFiles?.length ? { testFiles: [...new Set(input.testFiles)].sort() } : {}),
    ...(input.evidenceDir ? { evidenceDir: input.evidenceDir } : {}),
    ...(input.note ? { note: input.note } : {}),
  };

  store.branches[branch] ??= {};
  store.branches[branch][input.storyId] = receipt;
  writeWhole(receiptsPath(resolvedRoot), `${JSON.stringify(store, null, 2)}\n`);
  return receipt;
}

/** Remove `.cache/qa/` (receipts and evidence bundles). */
export function clearQaCache(root: string): { removed: boolean; path: string } {
  const cacheDir = path.join(path.resolve(root), QA_CACHE_DIR);
  const existed = fs.existsSync(cacheDir);
  fs.rmSync(cacheDir, { recursive: true, force: true });
  return { removed: existed, path: cacheDir };
}

/**
 * Plan which stories are cached, stale, failed, new, or uncovered, and select
 * the minimal set of stories & test files to run.
 */
export function planQa(root: string, options: QaPlanOptions = {}): QaPlan {
  const resolvedRoot = fs.realpathSync(path.resolve(root));
  const branch = options.branch?.trim() || getCurrentBranch(resolvedRoot);
  const store = readQaReceipts(resolvedRoot);
  const specs = specFiles(resolvedRoot).length ? readSpecs(resolvedRoot) : [];
  const allStories = discoverStories(resolvedRoot, { specs });
  const memo = createQaFingerprintMemo(specs, resolvedRoot);
  const changedFiles = getChangedFiles(resolvedRoot, options.base);
  const changedSet = new Set(changedFiles);

  const matchedIds = options.story?.trim()
    ? new Set(findStories(allStories, options.story).map((s) => s.id))
    : undefined;

  const modeAll = Boolean(options.all);
  const changedOnly = options.changed ?? (!modeAll && !matchedIds);

  const allTrackedFiles = new Set<string>();
  const entries: QaPlanEntry[] = [];

  for (const story of allStories) {
    const fp = computeStoryFingerprint(resolvedRoot, story, {
      maxImportDepth: options.maxImportDepth,
      emulatorManifest: options.emulatorManifest,
      specs,
      memo,
    });
    for (const file of fp.trackedFiles) allTrackedFiles.add(file);

    if (matchedIds && !matchedIds.has(story.id)) continue;

    const receipt = lookupReceipt(store, story.id, branch);
    const touchedChangedFiles = fp.trackedFiles.filter((file) => changedSet.has(file));

    let status: QaStoryPlanStatus;
    let reason: string;

    if (!receipt) {
      if (story.coverage === "uncovered") {
        status = "uncovered";
        reason = "no citing tests or QA flows yet";
      } else {
        status = "new";
        reason = "no cached QA receipt yet";
      }
    } else if (receipt.status === "fail") {
      status = "failed";
      reason = `last receipt failed on ${receipt.branch}`;
    } else if (receipt.fingerprint === fp.fingerprint) {
      status = "cached";
      reason = receipt.branch === branch
        ? "fingerprint matches cached passing receipt"
        : `fingerprint matches cached passing receipt on ${receipt.branch}`;
    } else {
      status = "stale";
      reason = touchedChangedFiles.length
        ? `fingerprint changed (${touchedChangedFiles.slice(0, 3).join(", ")})`
        : "story, code, or emulator fingerprint changed";
    }

    const selected = modeAll
      ? true
      : matchedIds && options.changed === undefined
        ? true
        : changedOnly
          ? status === "stale" || status === "failed" || status === "new"
          : true;

    entries.push({
      story,
      status,
      selected,
      fingerprint: fp.fingerprint,
      closureFiles: fp.closureFiles,
      emulatorFiles: fp.emulatorFiles,
      trackedFiles: fp.trackedFiles,
      changedFiles: touchedChangedFiles,
      ...(receipt ? { receipt } : {}),
      reason,
    });
  }

  const unmappedChangedFiles = changedFiles.filter(
    (file) => !allTrackedFiles.has(file) && !IGNORED_UNMAPPED.test(file),
  );

  const selectedStories = entries.filter((entry) => entry.selected);
  const selectedTestFiles = [...new Set(selectedStories.flatMap((entry) => entry.story.testFiles))].sort();

  const summary = {
    total: entries.length,
    cached: entries.filter((e) => e.status === "cached").length,
    stale: entries.filter((e) => e.status === "stale").length,
    failed: entries.filter((e) => e.status === "failed").length,
    new: entries.filter((e) => e.status === "new").length,
    uncovered: entries.filter((e) => e.status === "uncovered").length,
    selected: selectedStories.length,
  };

  return {
    root: resolvedRoot,
    branch,
    defaultBranch: store.defaultBranch,
    changedFiles,
    unmappedChangedFiles,
    stories: entries,
    selectedStories,
    selectedTestFiles,
    summary,
  };
}
