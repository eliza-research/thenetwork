#!/usr/bin/env node
/**
 * Monorepo story-driven QA runner for The Network, wrapping
 * `tools/vibestack/vibestack/qa/{stories,cache,evidence,cli}.ts`.
 *
 * Enhancements over single-package `vibestack/qa`:
 * - Uses `spec.exclude: ["models", "product"]` (from root `package.json#vibestack`).
 * - Scans ALL `pnpm-workspace.yaml` packages (`apps/*`, `packages/*`) plus root `""`
 *   (covering `sites/`, `deploy/`, `scripts/`, `test/`, `tests/e2e/`, `packages/db/`).
 * - Uses `develop` as the default branch and default diff base branch.
 * - Ensures `pnpm run connector:css` is up to date before running Vitest, loads `.env`
 *   (`--env-file-if-exists=.env`), and runs Vitest from root `vitest.config.ts`
 *   (avoiding `apps/site/vite.config.ts` and `packages/ui/vitest.config.ts` cwd traps).
 * - Skips Vitest completely in ms on cache hits (including repeated `run --story <query>`).
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../tools/vibestack/vibestack/config.ts";
import { heading, isKind, isStd, readSpecs, specFiles, type Spec } from "../tools/vibestack/vibestack/parse.ts";
import { writeWhole } from "../tools/vibestack/vibestack/run.ts";
import {
  citations,
  codeDirs,
  findGitTopLevel,
  isTestFile,
  owner,
  workspacePackages,
  type Citation,
} from "../tools/vibestack/vibestack/util.ts";
import {
  clearQaCache,
  computeStoryFingerprint,
  createQaFingerprintMemo,
  getChangedFiles,
  getCurrentBranch,
  QA_RECEIPTS_FILE,
  QA_SCHEMA_VERSION,
  readQaReceipts,
  type QaPlan,
  type QaPlanEntry,
  type QaPlanOptions,
  type QaReceipt,
  type QaReceiptStatus,
  type QaReceiptStore,
  type QaStoryPlanStatus,
} from "../tools/vibestack/vibestack/qa/cache.ts";
import { QA_USAGE, type QaCliIo } from "../tools/vibestack/vibestack/qa/cli.ts";
import { writeEvidenceBundle } from "../tools/vibestack/vibestack/qa/evidence.ts";
import { findStories, slugifyStory, type QaStory } from "../tools/vibestack/vibestack/qa/stories.ts";

const STORY_HEADING = /^Story:\s*/i;
const QA_FILE_PATTERN = /(?:^|\/)(?:qa|e2e|capture)\/|(?:\.qa(?:\.test)?|\.flow)\.[^/.]+$/;
const TEST_FILE_PATTERN = /\.(?:test|spec)\.[^/.]+$/;
const IGNORED_UNMAPPED = /^(?:\.cache\/|\.spec-cache\/|\.studio\/|gen\/|research\/|docs\/results\/|spec\/lock\.json$|pnpm-lock\.yaml$|package-lock\.json$|yarn\.lock$|\.gitignore$)/;
const DEPLOY_WORKER_TEST = "deploy/worker.test.ts";

interface ParsedFlags {
  json: boolean;
  summary: boolean;
  changed?: boolean;
  all: boolean;
  noCache: boolean;
  base?: string;
  story?: string;
  status?: string;
  evidence?: string;
  note?: string;
  branch?: string;
  positionals: string[];
}

interface VitestJsonFileResult {
  name?: string;
  status?: string;
  message?: string;
  assertionResults?: Array<{
    fullName?: string;
    title?: string;
    status?: string;
    failureMessages?: string[];
  }>;
}

interface VitestRunOutcome {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  unexplainedFailure: boolean;
  fileResults: Map<string, { passed: boolean; messages: string[] }>;
}

function executionFingerprint(...args: Parameters<typeof computeStoryFingerprint>) {
  const fp = computeStoryFingerprint(...args);
  return { ...fp, fingerprint: createHash("sha256").update("complete-vitest-v1:").update(fp.fingerprint).digest("hex") };
}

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

function stripLeadingCodeDir(file: string): string {
  return file.replace(/^(?:(?:apps|packages)\/[^/]+\/)/, "");
}

function isQaPath(file: string): boolean {
  return QA_FILE_PATTERN.test(file);
}

function isRunnableTestPath(file: string): boolean {
  const local = stripLeadingCodeDir(file);
  if (isTestFile(local)) return true;
  if (/(?:^|\/)test\/drivers\//.test(file)) return false;
  return TEST_FILE_PATTERN.test(local);
}

function parseWorkspaceGlobs(root: string): string[] {
  const file = path.join(root, "pnpm-workspace.yaml");
  if (!isFile(file)) return [];
  const text = fs.readFileSync(file, "utf8");
  const patterns: string[] = [];
  let inPackages = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (!rawLine.startsWith(" ") && !rawLine.startsWith("\t")) {
      inPackages = trimmed === "packages:" || trimmed.startsWith("packages:");
      continue;
    }
    if (!inPackages) continue;
    const match = /^-\s+["']?([^"'#]+?)["']?\s*$/.exec(trimmed);
    if (match) patterns.push(match[1].trim());
  }
  return patterns;
}

/** Discover root + all `pnpm-workspace.yaml` packages (`apps/*`, `packages/*`) without their own spec tree. */
export function discoverMonorepoCodeDirs(root: string): string[] {
  const resolvedRoot = fs.realpathSync(path.resolve(root));
  const specDir = loadConfig(resolvedRoot).spec.dir;
  const dirs = new Set<string>(codeDirs(resolvedRoot));

  const addIfPackage = (dirAbs: string) => {
    const rel = toPosix(path.relative(resolvedRoot, dirAbs));
    if (!rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) return;
    if (!isFile(path.join(dirAbs, "package.json"))) return;
    if (fs.existsSync(path.join(dirAbs, specDir))) return;
    dirs.add(`${rel}/`);
  };

  try {
    for (const { directory } of workspacePackages(resolvedRoot)) {
      addIfPackage(directory);
    }
  } catch {
    // Fall through to pnpm-workspace.yaml scan.
  }

  for (const pattern of parseWorkspaceGlobs(resolvedRoot)) {
    const clean = pattern.replaceAll("\\", "/").replace(/\/+$/, "");
    if (!clean || clean.startsWith("!")) continue;
    if (clean.endsWith("/*")) {
      const parentRel = clean.slice(0, -2);
      const parentAbs = path.join(resolvedRoot, parentRel);
      if (!fs.existsSync(parentAbs)) continue;
      for (const entry of fs.readdirSync(parentAbs, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        addIfPackage(path.join(parentAbs, entry.name));
      }
    } else {
      addIfPackage(path.join(resolvedRoot, clean));
    }
  }

  return [...dirs].sort();
}

function transitiveImportedSpecs(spec: Spec, byName: Map<string, Spec>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const visit = (current: Spec) => {
    for (const depName of [...current.imports, ...current.kinds.map((k) => k.module)]) {
      const dep = byName.get(depName);
      if (!dep || seen.has(dep.file)) continue;
      seen.add(dep.file);
      out.push(dep.file);
      visit(dep);
    }
  };
  visit(spec);
  return out.sort();
}

function indexCitations(rows: readonly Citation[]): Map<string, Set<string>> {
  const byTarget = new Map<string, Set<string>>();
  for (const row of rows) {
    const colon = row.at.lastIndexOf(":");
    const file = (colon > 0 ? row.at.slice(0, colon) : row.at).replaceAll("\\", "/");
    const key = `${row.spec}\0${row.heading}`;
    let files = byTarget.get(key);
    if (!files) {
      files = new Set();
      byTarget.set(key, files);
    }
    files.add(file);
  }
  return byTarget;
}

const SOURCE_FILE_EXTS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".vibe"]);
const SKIP_SCAN_DIRS = new Set([
  ".git",
  ".cache",
  ".spec-cache",
  ".studio",
  ".eliza",
  "node_modules",
  "dist",
  "build",
  "coverage",
  "gen",
  "runs",
  "prototype",
  "tools",
  "test",
  "tests",
  "__tests__",
  "evals",
  "fixtures",
]);
const IMPORT_SPECIFIER_RE = /(?:from\s+|import\s*\(\s*|import\s+)["']([^"']+)["']/g;

function walkProdSourceFiles(root: string, startAbs: string, out: string[], visitedDirs: Set<string>): void {
  let realDir: string;
  try {
    realDir = fs.realpathSync(startAbs);
  } catch {
    return;
  }
  if (visitedDirs.has(realDir)) return;
  visitedDirs.add(realDir);

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(startAbs, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") && entry.name !== ".vibe") continue;
    const full = path.join(startAbs, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_SCAN_DIRS.has(entry.name)) continue;
      walkProdSourceFiles(root, full, out, visitedDirs);
      continue;
    }
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name);
    if (!SOURCE_FILE_EXTS.has(ext)) continue;
    if (entry.name.endsWith(".d.ts")) continue;
    const rel = toPosix(path.relative(root, full));
    if (rel.startsWith("..") || path.isAbsolute(rel)) continue;
    if (rel.startsWith("packages/core/src/generated/") || rel.startsWith("packages/core/src/vibe/generated/")) continue;
    if (rel.startsWith("packages/core/src/vibe/") && ext === ".js") continue;
    if (isQaPath(rel) || isRunnableTestPath(rel)) continue;
    out.push(rel);
  }
}

function indexGeneratedAndVibeImports(
  root: string,
  dirs: readonly string[],
  specNames: ReadonlySet<string>,
): Map<string, Set<string>> {
  const bySpecName = new Map<string, Set<string>>();
  const add = (specName: string, relFile: string) => {
    if (!specNames.has(specName)) return;
    let set = bySpecName.get(specName);
    if (!set) {
      set = new Set<string>();
      bySpecName.set(specName, set);
    }
    set.add(relFile);
  };

  // Map each packages/core/src/vibe/<shell>.vibe to the generated spec(s) it imports.
  const vibeShellToSpecs = new Map<string, Set<string>>();
  const vibeDirAbs = path.join(root, "packages/core/src/vibe");
  if (fs.existsSync(vibeDirAbs)) {
    for (const entry of fs.readdirSync(vibeDirAbs, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".vibe")) continue;
      const shellBase = entry.name.slice(0, -".vibe".length);
      const relVibe = `packages/core/src/vibe/${entry.name}`;
      let text = "";
      try {
        text = fs.readFileSync(path.join(vibeDirAbs, entry.name), "utf8");
      } catch {
        continue;
      }
      for (const m of text.matchAll(IMPORT_SPECIFIER_RE)) {
        const specPath = m[1];
        const eff = /(?:^|\/)generated\/([A-Za-z0-9_-]+)(?:\.effect)?(?:\.[a-z]+)?$/.exec(specPath);
        if (!eff) continue;
        const targetSpec = eff[1];
        if (!specNames.has(targetSpec)) continue;
        let targets = vibeShellToSpecs.get(shellBase);
        if (!targets) {
          targets = new Set<string>();
          vibeShellToSpecs.set(shellBase, targets);
        }
        targets.add(targetSpec);
        add(targetSpec, relVibe);
      }
    }
  }

  const scanRoots = new Set<string>();
  for (const dir of dirs) {
    const clean = dir.replace(/\/+$/, "");
    if (!clean || clean === ".") {
      for (const top of ["apps", "packages", "deploy", "scripts", "sites", "plugins"]) {
        const candidate = path.join(root, top);
        if (fs.existsSync(candidate)) scanRoots.add(candidate);
      }
    } else {
      const candidate = path.join(root, clean);
      if (fs.existsSync(candidate)) scanRoots.add(candidate);
    }
  }

  const prodFiles: string[] = [];
  const visitedDirs = new Set<string>();
  for (const scanRoot of [...scanRoots].sort()) {
    walkProdSourceFiles(root, scanRoot, prodFiles, visitedDirs);
  }

  const genPrefix = "packages/core/src/generated/";
  const vibePrefix = "packages/core/src/vibe/";

  for (const rel of prodFiles) {
    let text = "";
    try {
      text = fs.readFileSync(path.join(root, rel), "utf8");
    } catch {
      continue;
    }
    if (!text.includes("generated/") && !text.includes("vibe/")) continue;
    const fromDir = path.dirname(path.join(root, rel));
    for (const m of text.matchAll(IMPORT_SPECIFIER_RE)) {
      const specPath = m[1];
      if (!specPath.startsWith(".") && !specPath.includes("packages/core/src/")) continue;
      if (!specPath.includes("generated/") && !specPath.includes("vibe/")) continue;
      const resolvedAbs = specPath.startsWith(".")
        ? path.resolve(fromDir, specPath)
        : path.resolve(root, specPath);
      const resolvedRel = toPosix(path.relative(root, resolvedAbs));

      if (resolvedRel.startsWith(genPrefix)) {
        const tail = resolvedRel.slice(genPrefix.length);
        const modName = tail.replace(/(?:\.effect)?\.(?:ts|tsx|mts|cts|js|mjs|cjs|vibe)$/, "");
        if (!modName.includes("/")) add(modName, rel);
        continue;
      }

      if (resolvedRel.startsWith(vibePrefix)) {
        const tail = resolvedRel.slice(vibePrefix.length);
        const stripped = tail.replace(/\.(?:ts|tsx|mts|cts|js|mjs|cjs|vibe)$/, "");
        if (stripped.startsWith("generated/")) {
          const modName = stripped.slice("generated/".length).replace(/\.effect$/, "");
          if (!modName.includes("/")) add(modName, rel);
        } else if (!stripped.includes("/")) {
          const mappedSpecs = vibeShellToSpecs.get(stripped);
          if (mappedSpecs) {
            for (const targetSpec of mappedSpecs) add(targetSpec, rel);
          }
          add(stripped, rel);
        }
      }
    }
  }

  return bySpecName;
}

/** Discover every `## Story:` heading across formal specs and join citing files across all workspace packages. */
export function discoverMonorepoStories(root: string, options: { specs?: readonly Spec[] } = {}): QaStory[] {
  const resolvedRoot = fs.realpathSync(path.resolve(root));
  const specs = options.specs ?? (specFiles(resolvedRoot).length ? readSpecs(resolvedRoot) : []);
  if (!specs.length) return [];

  const byName = new Map(specs.map((spec) => [spec.name, spec]));
  const dirs = discoverMonorepoCodeDirs(resolvedRoot);
  const citedByTarget = indexCitations(citations(resolvedRoot, dirs));
  const prodImportersBySpec = indexGeneratedAndVibeImports(resolvedRoot, dirs, new Set(byName.keys()));
  const prototypeAssets = fs.globSync("prototype/**/*", { cwd: resolvedRoot, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => toPosix(path.relative(resolvedRoot, path.join(entry.parentPath, entry.name))));
  const browserInputs = new Map([
    ["tests/qa/prototypes.qa.test.ts", prototypeAssets.filter(file => file !== "prototype/corporation.html")],
    ["tests/qa/corporation-prototype.qa.test.ts", prototypeAssets.filter(file => !file.endsWith(".html") || file === "prototype/corporation.html")],
  ]);

  const usedSlugs = new Map<string, number>();
  const stories: QaStory[] = [];

  for (const spec of specs) {
    if (isStd(spec.file) || isKind(spec)) continue;
    const specOwner = owner(resolvedRoot, spec.file);
    const importedSpecs = transitiveImportedSpecs(spec, byName);
    const importedSpecSrcFiles = prodImportersBySpec.get(spec.name);

    for (const story of spec.stories) {
      if (!STORY_HEADING.test(story.title)) continue;
      const storyRules = spec.rules.filter((rule) => rule.story === story.title);

      const citingFiles = new Set<string>();
      const collect = (targetHeading: string) => {
        const files = citedByTarget.get(`${spec.file}\0${targetHeading}`);
        if (files) for (const file of files) citingFiles.add(file);
      };
      collect(story.title);
      for (const rule of storyRules) collect(heading(rule));

      const srcFiles: string[] = [];
      const testFiles: string[] = [];
      const qaFiles: string[] = [];

      const srcSet = new Set<string>();
      if (importedSpecSrcFiles) {
        for (const file of importedSpecSrcFiles) srcSet.add(file);
      }

      for (const file of [...citingFiles].sort()) {
        const qa = isQaPath(file);
        const test = isRunnableTestPath(file);
        for (const input of browserInputs.get(file) ?? []) srcSet.add(input);
        if (qa) qaFiles.push(file);
        if (test) testFiles.push(file);
        if (!qa && !test) srcSet.add(file);
      }
      for (const file of [...srcSet].sort()) srcFiles.push(file);

      const baseSlug = slugifyStory(spec.file, story.title);
      const count = usedSlugs.get(baseSlug) ?? 0;
      usedSlugs.set(baseSlug, count + 1);
      const slug = count === 0 ? baseSlug : `${baseSlug}-${count + 1}`;

      stories.push({
        id: `${spec.file}, "${story.title}"`,
        slug,
        spec: spec.file,
        specName: spec.name,
        ...(specOwner ? { owner: specOwner } : {}),
        title: story.title,
        line: story.line,
        prose: story.prose,
        rules: storyRules,
        importedSpecs,
        srcFiles,
        testFiles,
        qaFiles,
        coverage: testFiles.length > 0 || qaFiles.length > 0 ? "covered" : "uncovered",
      });
    }
  }

  return stories.sort((a, b) => a.spec.localeCompare(b.spec) || a.line - b.line);
}

function resolveGitCommonDir(root: string): string | undefined {
  const gitTop = findGitTopLevel(root);
  if (!gitTop) return undefined;
  const dotGit = path.join(gitTop, ".git");
  const stat = fs.lstatSync(dotGit, { throwIfNoEntry: false });
  if (!stat) return undefined;
  let gitDir = dotGit;
  if (stat.isFile()) {
    const match = /^gitdir:\s*(.+)$/.exec(fs.readFileSync(dotGit, "utf8").trim());
    if (!match) return undefined;
    gitDir = path.resolve(gitTop, match[1].trim());
  }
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

/** Prefer `develop` as the default branch for The Network, falling back to `origin/HEAD`, `main`, `master`. */
export function getRepoDefaultBranch(root: string): string {
  const commonDir = resolveGitCommonDir(root);
  if (commonDir) {
    const packedRefsPath = path.join(commonDir, "packed-refs");
    const packedText = isFile(packedRefsPath) ? fs.readFileSync(packedRefsPath, "utf8") : "";
    const hasRef = (ref: string) =>
      isFile(path.join(commonDir, ...ref.split("/")))
      || packedText.includes(` ${ref}\n`)
      || packedText.endsWith(` ${ref}`);

    if (hasRef("refs/remotes/origin/develop") || hasRef("refs/heads/develop")) {
      return "develop";
    }
    const originHead = path.join(commonDir, "refs", "remotes", "origin", "HEAD");
    if (isFile(originHead)) {
      try {
        const ref = fs.readFileSync(originHead, "utf8").trim();
        const match = /^ref:\s*refs\/remotes\/[^/]+\/(.+)$/.exec(ref);
        if (match) return match[1];
      } catch {
        // Fall through.
      }
    }
    for (const candidate of ["main", "master"]) {
      if (hasRef(`refs/heads/${candidate}`) || hasRef(`refs/remotes/origin/${candidate}`)) {
        return candidate;
      }
    }
  }
  return "develop";
}

function resolveDiffBaseRef(root: string, defaultBranch: string): string {
  const commonDir = resolveGitCommonDir(root);
  if (commonDir) {
    const remoteRef = `refs/remotes/origin/${defaultBranch}`;
    const packedRefsPath = path.join(commonDir, "packed-refs");
    const packedText = isFile(packedRefsPath) ? fs.readFileSync(packedRefsPath, "utf8") : "";
    if (
      isFile(path.join(commonDir, ...remoteRef.split("/")))
      || packedText.includes(` ${remoteRef}\n`)
      || packedText.endsWith(` ${remoteRef}`)
    ) {
      return `origin/${defaultBranch}`;
    }
  }
  return defaultBranch;
}

function readStoreWithDefault(root: string, defaultBranch: string): QaReceiptStore {
  const store = readQaReceipts(root);
  return {
    version: QA_SCHEMA_VERSION,
    defaultBranch,
    branches: store.branches,
  };
}

function recordReceiptWithDefault(
  root: string,
  defaultBranch: string,
  input: {
    storyId: string;
    fingerprint: string;
    status: QaReceiptStatus;
    durationMs?: number;
    testFiles?: string[];
    evidenceDir?: string;
    note?: string;
    branch?: string;
  },
): QaReceipt {
  const resolvedRoot = path.resolve(root);
  const store = readStoreWithDefault(resolvedRoot, defaultBranch);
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
  writeWhole(path.join(resolvedRoot, QA_RECEIPTS_FILE), `${JSON.stringify(store, null, 2)}\n`);
  return receipt;
}

function lookupReceipt(store: QaReceiptStore, storyId: string, branch: string, defaultBranch: string): QaReceipt | undefined {
  return (
    store.branches[branch]?.[storyId]
    ?? (branch !== defaultBranch ? store.branches[defaultBranch]?.[storyId] : undefined)
    ?? (branch !== store.defaultBranch ? store.branches[store.defaultBranch]?.[storyId] : undefined)
  );
}

/** Monorepo-aware `planQa` covering all workspace packages with `develop` default branch. */
export function planMonorepoQa(root: string, options: QaPlanOptions = {}): QaPlan {
  const resolvedRoot = fs.realpathSync(path.resolve(root));
  const branch = options.branch?.trim() || getCurrentBranch(resolvedRoot);
  const defaultBranch = getRepoDefaultBranch(resolvedRoot);
  const store = readStoreWithDefault(resolvedRoot, defaultBranch);
  const specs = specFiles(resolvedRoot).length ? readSpecs(resolvedRoot) : [];
  const allStories = discoverMonorepoStories(resolvedRoot, { specs });
  const memo = createQaFingerprintMemo(specs, resolvedRoot);
  const effectiveBase = options.base ?? (branch !== defaultBranch ? resolveDiffBaseRef(resolvedRoot, defaultBranch) : undefined);
  const changedFiles = getChangedFiles(resolvedRoot, effectiveBase);
  const changedSet = new Set(changedFiles);

  const matchedIds = options.story?.trim()
    ? new Set(findStories(allStories, options.story).map((s) => s.id))
    : undefined;

  const modeAll = Boolean(options.all);
  const changedOnly = options.changed ?? (!modeAll && !matchedIds);

  const allTrackedFiles = new Set<string>();
  const entries: QaPlanEntry[] = [];

  for (const story of allStories) {
    const fp = executionFingerprint(resolvedRoot, story, {
      maxImportDepth: options.maxImportDepth,
      emulatorManifest: options.emulatorManifest,
      specs,
      memo,
    });
    for (const file of fp.trackedFiles) allTrackedFiles.add(file);

    if (matchedIds && !matchedIds.has(story.id)) continue;

    const receipt = lookupReceipt(store, story.id, branch, defaultBranch);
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
    defaultBranch,
    changedFiles,
    unmappedChangedFiles,
    stories: entries,
    selectedStories,
    selectedTestFiles,
    warnings: [],
    summary,
  };
}

function parseFlags(args: readonly string[]): ParsedFlags {
  const out: ParsedFlags = { json: false, summary: false, all: false, noCache: false, positionals: [] };
  const takeValue = (flag: string, index: number): [string, number] => {
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`${flag} requires a value`);
    }
    return [value, index + 1];
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      out.positionals.push(...args.slice(i + 1));
      break;
    }
    if (arg === "--json") out.json = true;
    else if (arg === "--summary") out.summary = true;
    else if (arg === "--changed") out.changed = true;
    else if (arg === "--all") out.all = true;
    else if (arg === "--no-cache") out.noCache = true;
    else if (arg === "--base") [out.base, i] = takeValue(arg, i);
    else if (arg === "--story") [out.story, i] = takeValue(arg, i);
    else if (arg === "--status") [out.status, i] = takeValue(arg, i);
    else if (arg === "--evidence") [out.evidence, i] = takeValue(arg, i);
    else if (arg === "--note") [out.note, i] = takeValue(arg, i);
    else if (arg === "--branch") [out.branch, i] = takeValue(arg, i);
    else if (arg.startsWith("-")) throw new Error(`unknown option: ${arg}`);
    else out.positionals.push(arg);
  }
  return out;
}

function detectPlaywrightModule(root: string): string | undefined {
  if (process.env.PLAYWRIGHT_MODULE && fs.existsSync(process.env.PLAYWRIGHT_MODULE)) {
    return process.env.PLAYWRIGHT_MODULE;
  }
  const candidates = [
    path.join(root, "packages/ui/node_modules/playwright/index.mjs"),
    path.join(root, "node_modules/playwright/index.mjs"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

function runPnpmScript(root: string, script: string, extraArgs: readonly string[] = []): void {
  const pnpmRes = spawnSync("pnpm", ["run", script, ...extraArgs], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (!pnpmRes.error && pnpmRes.status === 0) return;

  const corepackRes = spawnSync("corepack", ["pnpm@10.24.0", "run", script, ...extraArgs], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (!corepackRes.error && corepackRes.status === 0) return;

  const details = `${corepackRes.stderr ?? ""}\n${pnpmRes.stderr ?? ""}`.trim();
  throw new Error(`pnpm run ${script} failed${details ? `: ${details.slice(-1000)}` : ""}`);
}

/** Ensure connector CSS is built before Vitest executes (only called when tests actually run). */
function ensureConnectorCss(root: string): void {
  runPnpmScript(root, "connector:css");
}

async function runRootVitestBatch(
  root: string,
  relTestFiles: readonly string[],
  configFile?: string,
): Promise<VitestRunOutcome> {
  const vitestMjs = path.join(root, "node_modules", "vitest", "vitest.mjs");
  if (!isFile(vitestMjs)) {
    throw new Error(`vitest is not installed at ${vitestMjs}; run pnpm install`);
  }

  const reportDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-qa-vitest-"));
  const reportFile = path.join(reportDir, "report.json");
  const started = performance.now();

  const nodeArgs = [
    "--env-file-if-exists=.env",
    vitestMjs,
    "run",
    ...(configFile ? ["--config", configFile] : []),
    "--reporter=json",
    "--outputFile",
    reportFile,
    ...relTestFiles,
  ];

  const playwrightModule = detectPlaywrightModule(root);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NO_COLOR: "1",
    FORCE_COLOR: "0",
    ...(playwrightModule ? { PLAYWRIGHT_MODULE: playwrightModule } : {}),
  };

  try {
    const result = await new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, nodeArgs, {
        cwd: root,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
      child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
      child.once("error", reject);
      child.once("close", (code) => resolve({ exitCode: code ?? 1, stdout, stderr }));
    });

    const durationMs = Math.round(performance.now() - started);
    const fileResults = new Map<string, { passed: boolean; messages: string[] }>();
    const realRoot = fs.realpathSync(root);
    let reportedFailure = false;

    if (fs.existsSync(reportFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(reportFile, "utf8")) as { testResults?: VitestJsonFileResult[] };
        for (const item of parsed.testResults ?? []) {
          if (!item.name) continue;
          if (item.status === "failed") reportedFailure = true;
          let realFile = item.name;
          try { realFile = fs.realpathSync(item.name); } catch { /* keep raw path */ }
          const key = toPosix(path.relative(realRoot, realFile));
          const messages: string[] = [];
          if (item.message) messages.push(item.message.trim());
          const assertions = item.assertionResults ?? [];
          if (!assertions.length) messages.push(`No test results for ${key}`);
          for (const assertion of assertions) {
            if (assertion.status === "failed") {
              const title = assertion.fullName || assertion.title || "failed test";
              const details = assertion.failureMessages?.join("\n").trim();
              messages.push(details ? `${title}: ${details}` : title);
            } else if (assertion.status !== "passed") {
              messages.push(`${assertion.fullName || assertion.title || key}: ${assertion.status || "no status"}`);
            }
          }
          fileResults.set(key, { passed: item.status === "passed" && assertions.length > 0 && assertions.every(a => a.status === "passed"), messages });
        }
      } catch {
        fileResults.clear();
      }
    }

    return {
      exitCode: result.exitCode,
      unexplainedFailure: result.exitCode !== 0 && !reportedFailure,
      stdout: result.stdout,
      stderr: result.stderr,
      durationMs,
      fileResults,
    };
  } finally {
    fs.rmSync(reportDir, { recursive: true, force: true });
  }
}

function summarizeStoryForJson(entry: QaPlanEntry) {
  return {
    id: entry.story.id,
    slug: entry.story.slug,
    spec: entry.story.spec,
    title: entry.story.title,
    line: entry.story.line,
    coverage: entry.story.coverage,
    status: entry.status,
    selected: entry.selected,
    fingerprint: entry.fingerprint,
    srcFiles: entry.story.srcFiles,
    testFiles: entry.story.testFiles,
    qaFiles: entry.story.qaFiles,
    changedFiles: entry.changedFiles,
    reason: entry.reason,
    ...(entry.receipt ? { receipt: entry.receipt } : {}),
  };
}

function serializePlan(plan: QaPlan, compact = false) {
  const base = {
    root: plan.root,
    branch: plan.branch,
    defaultBranch: plan.defaultBranch,
    changedFiles: plan.changedFiles,
    unmappedChangedFiles: plan.unmappedChangedFiles,
    summary: plan.summary,
    selectedTestFiles: plan.selectedTestFiles,
  };
  if (compact) {
    return {
      ...base,
      selectedStoryIds: plan.selectedStories.map((entry) => entry.story.id),
    };
  }
  return {
    ...base,
    stories: plan.stories.map(summarizeStoryForJson),
  };
}

function formatPlanText(plan: QaPlan, title: string, compact = false): string {
  const { summary } = plan;
  const lines = [
    `${title} (branch: ${plan.branch}, default: ${plan.defaultBranch})`,
    `  stories: ${summary.total} total | ${summary.cached} cached | ${summary.stale} stale | ${summary.failed} failed | ${summary.new} new | ${summary.uncovered} uncovered`,
  ];
  if (!compact) {
    for (const entry of plan.stories) {
      const marker = entry.selected ? "*" : " ";
      lines.push(`  ${marker} [${entry.status.padEnd(9)}] ${entry.story.id} — ${entry.reason}`);
    }
  }
  if (plan.selectedTestFiles.length) {
    lines.push(`  selected tests (${plan.selectedTestFiles.length}): ${plan.selectedTestFiles.join(", ")}`);
  }
  if (plan.unmappedChangedFiles.length) {
    lines.push(`  unmapped changed files (${plan.unmappedChangedFiles.length}): ${plan.unmappedChangedFiles.join(", ")}`);
  }
  return `${lines.join("\n")}\n`;
}

function formatStoryRef(story: QaStory) {
  return {
    id: story.id,
    slug: story.slug,
    spec: story.spec,
    title: story.title,
    line: story.line,
    coverage: story.coverage,
  };
}

/**
 * CLI handler for `pnpm run spec:qa -- <plan|run|record|status|clean> [options]`.
 */
export async function runMonorepoQaCommand(
  rawArgs: readonly string[],
  root = process.cwd(),
  io: QaCliIo = {},
): Promise<number> {
  const out = io.stdout ?? ((text: string) => { process.stdout.write(text); });
  const err = io.stderr ?? ((text: string) => { process.stderr.write(text); });
  const args = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
  const [subcommand, ...rest] = args;
  const wantsJson = args.includes("--json");
  const fail = (message: string): number => {
    if (wantsJson) out(`${JSON.stringify({ ok: false, error: message }, null, 2)}\n`);
    else err(`${message}\n`);
    return 1;
  };

  if (!subcommand || subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
    out(`${QA_USAGE.replace("vibestack qa", "pnpm run spec:qa --")}\n`);
    return 0;
  }

  let flags: ParsedFlags;
  try {
    flags = parseFlags(rest);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }

  const targetRoot = flags.positionals[0] ? path.resolve(root, flags.positionals[0]) : path.resolve(root);
  const defaultBranch = getRepoDefaultBranch(targetRoot);

  try {
    if (subcommand === "plan") {
      const plan = planMonorepoQa(targetRoot, {
        changed: flags.changed,
        base: flags.base,
        story: flags.story,
        all: flags.all,
        branch: flags.branch,
      });
      if (flags.json) {
        out(`${JSON.stringify({ ok: true, ...serializePlan(plan, flags.summary) }, null, 2)}\n`);
      } else {
        out(formatPlanText(plan, "qa plan", flags.summary));
      }
      return 0;
    }

    if (subcommand === "status") {
      const plan = planMonorepoQa(targetRoot, { all: true, branch: flags.branch });
      const covered = plan.stories.filter((e) => e.story.coverage === "covered").length;
      const uncovered = plan.stories.length - covered;
      const payload = {
        ok: true,
        coverage: { covered, uncovered, total: plan.stories.length },
        ...serializePlan(plan, flags.summary),
      };
      if (flags.json) {
        out(`${JSON.stringify(payload, null, 2)}\n`);
      } else {
        out(formatPlanText(plan, `qa status (${covered}/${plan.stories.length} stories covered)`, flags.summary));
      }
      return 0;
    }

    if (subcommand === "clean") {
      const result = clearQaCache(targetRoot);
      if (flags.json) {
        out(`${JSON.stringify({ ok: true, ...result }, null, 2)}\n`);
      } else {
        out(result.removed ? `cleared QA cache: ${result.path}\n` : `QA cache already clean: ${result.path}\n`);
      }
      return 0;
    }

    if (subcommand === "record") {
      if (!flags.story?.trim()) {
        return fail("record requires --story <id-or-query>");
      }
      if (flags.status !== "pass" && flags.status !== "fail") {
        return fail("record requires --status <pass|fail>");
      }
      const stories = discoverMonorepoStories(targetRoot);
      const matches = findStories(stories, flags.story);
      if (matches.length === 0) {
        return fail(`no story matched "${flags.story}"`);
      }
      if (matches.length > 1) {
        return fail(`multiple stories matched "${flags.story}": ${matches.map((m) => m.id).join(", ")}`);
      }
      const story = matches[0];
      const fp = executionFingerprint(targetRoot, story);
      const receipt = recordReceiptWithDefault(targetRoot, defaultBranch, {
        storyId: story.id,
        fingerprint: fp.fingerprint,
        status: flags.status as QaReceiptStatus,
        ...(story.testFiles.length ? { testFiles: story.testFiles } : {}),
        ...(flags.evidence ? { evidenceDir: flags.evidence } : {}),
        ...(flags.note ? { note: flags.note } : {}),
        ...(flags.branch ? { branch: flags.branch } : {}),
      });
      if (flags.json) {
        out(`${JSON.stringify({ ok: true, story: formatStoryRef(story), receipt }, null, 2)}\n`);
      } else {
        out(`recorded [${receipt.status}] ${story.id} (${receipt.fingerprint.slice(0, 12)})\n`);
      }
      return 0;
    }

    if (subcommand === "run") {
      const started = performance.now();
      const plan = planMonorepoQa(targetRoot, {
        changed: flags.noCache ? false : flags.changed,
        base: flags.base,
        story: flags.story,
        all: flags.all || flags.noCache,
        branch: flags.branch,
      });

      const runnableStories = plan.selectedStories.filter(
        (entry) => entry.story.testFiles.length > 0 && (flags.noCache || entry.status !== "cached"),
      );
      const testFiles = [...new Set(runnableStories.flatMap((entry) => entry.story.testFiles))].sort();

      if (testFiles.length === 0) {
        const durationMs = Math.round(performance.now() - started);
        const payload = {
          ok: true,
          skipped: true,
          durationMs,
          ranTestFiles: [] as string[],
          recorded: [] as QaReceipt[],
          evidence: [] as Array<{ storyId: string; summaryPath: string }>,
          plan: serializePlan(plan, flags.summary),
        };
        if (flags.json) {
          out(`${JSON.stringify(payload, null, 2)}\n`);
        } else {
          out(`qa run: skipped Vitest (${plan.summary.cached} cached, ${plan.summary.uncovered} uncovered, 0 test files selected) in ${durationMs}ms\n`);
        }
        return 0;
      }

      // Ensure connector CSS is fresh before Vitest runs.
      ensureConnectorCss(plan.root);

      // Run all root-configured tests from repo root `vitest.config.ts`, avoiding
      // `apps/site/vite.config.ts` and `packages/ui/vitest.config.ts` cwd traps.
      const deployWorkerFiles = testFiles.filter((file) => file === DEPLOY_WORKER_TEST);
      const rootFiles = testFiles.filter((file) => file !== DEPLOY_WORKER_TEST);

      const batchOutcomes = new Map<string, VitestRunOutcome>();

      if (rootFiles.length > 0) {
        const outcome = await runRootVitestBatch(plan.root, rootFiles);
        batchOutcomes.set("root", outcome);
      }

      if (deployWorkerFiles.length > 0) {
        runPnpmScript(plan.root, "sites:build");
        const outcome = await runRootVitestBatch(plan.root, deployWorkerFiles, "deploy/vitest.config.ts");
        batchOutcomes.set("deploy", outcome);
      }

      const recorded: QaReceipt[] = [];
      const evidence: Array<{ storyId: string; summaryPath: string }> = [];
      let failedCount = 0;

      for (const entry of runnableStories) {
        const storyMessages: string[] = [];
        let storyPassed = true;
        let storyDurationMs = 0;

        for (const testFile of entry.story.testFiles) {
          const batchKey = testFile === DEPLOY_WORKER_TEST ? "deploy" : "root";
          const batch = batchOutcomes.get(batchKey);
          if (batch) storyDurationMs = Math.max(storyDurationMs, batch.durationMs);
          const fileRes = batch?.fileResults.get(testFile);
          if (!fileRes?.passed) {
            storyPassed = false;
            if (fileRes?.messages.length) storyMessages.push(...fileRes.messages);
            else storyMessages.push(`No passing Vitest result for ${testFile}`);
          } else if (batch?.unexplainedFailure) {
            storyPassed = false;
            storyMessages.push(`Vitest exited with ${batch?.exitCode} outside a reported test failure`);
          }
        }

        let evidenceDir: string | undefined;
        if (!storyPassed) {
          failedCount++;
          const written = writeEvidenceBundle(plan.root, entry.story.slug, {
            storyId: entry.story.id,
            status: "fail",
            timestamp: new Date().toISOString(),
            consoleErrors: [],
            pageErrors: [],
            failedRequests: [],
            overflowFindings: [],
            notes: storyMessages.length ? storyMessages : ["vitest run failed"],
          });
          evidenceDir = written.evidenceDir;
          evidence.push({ storyId: entry.story.id, summaryPath: written.summaryPath });
        }

        const receipt = recordReceiptWithDefault(plan.root, defaultBranch, {
          storyId: entry.story.id,
          fingerprint: entry.fingerprint,
          status: storyPassed ? "pass" : "fail",
          durationMs: storyDurationMs,
          testFiles: entry.story.testFiles,
          ...(evidenceDir ? { evidenceDir } : {}),
          ...(storyMessages[0] ? { note: storyMessages[0].split("\n", 1)[0].slice(0, 200) } : {}),
          branch: plan.branch,
        });
        recorded.push(receipt);
      }

      const durationMs = Math.round(performance.now() - started);
      const ok = failedCount === 0 && [...batchOutcomes.values()].every(batch => batch.exitCode === 0);
      const payload = {
        ok,
        skipped: false,
        durationMs,
        ranTestFiles: testFiles.filter(file => batchOutcomes.get(file === DEPLOY_WORKER_TEST ? "deploy" : "root")?.fileResults.has(file)),
        recorded,
        evidence,
        plan: serializePlan(plan, flags.summary),
      };

      if (flags.json) {
        out(`${JSON.stringify(payload, null, 2)}\n`);
      } else {
        const passedCount = recorded.length - failedCount;
        out(`qa run: ${passedCount}/${recorded.length} stories passed (${testFiles.length} test files, ${plan.summary.cached} cached skipped) in ${durationMs}ms\n`);
        for (const item of evidence) {
          out(`  ✗ ${item.storyId} — evidence: ${item.summaryPath}\n`);
        }
      }
      return ok ? 0 : 1;
    }

    return fail(`unknown qa command: ${subcommand}`);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename);
if (isEntrypoint) {
  const repoRoot = path.resolve(import.meta.dirname, "..");
  process.exitCode = await runMonorepoQaCommand(process.argv.slice(2), repoRoot);
}
