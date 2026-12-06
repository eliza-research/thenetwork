import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "../config.ts";
import { heading, isKind, isStd, readSpecs, specFiles, type Rule, type Spec } from "../parse.ts";
import { citations, codeDirs, isTestFile, owner, workspacePackages, type Citation } from "../util.ts";

export type StoryCoverage = "covered" | "uncovered";

/** Canonical QA story record derived directly from `spec/**\/*.md` `## Story:` headings. */
export interface QaStory {
  /** Exact Vibestack citation identifier: `spec/path.md, "Story: Title"`. */
  id: string;
  /** Filesystem-safe deterministic slug unique within the project. */
  slug: string;
  /** Spec file path relative to project root (POSIX). */
  spec: string;
  /** Parsed spec module name. */
  specName: string;
  /** Monorepo owner directory (e.g. `apps/app`), when the spec belongs to an owner package. */
  owner?: string;
  /** Exact `##` heading title (e.g. `"Story: Say hello"`). */
  title: string;
  /** 1-based line number of the `## Story:` heading in `spec`. */
  line: number;
  /** Story prose text between the heading and its first `###` rule. */
  prose: string;
  /** All `###` rules defined under this story. */
  rules: Rule[];
  /** Spec files transitively imported by this story's spec (POSIX paths, including `std/`). */
  importedSpecs: string[];
  /** Citing implementation source files (POSIX paths relative to root). */
  srcFiles: string[];
  /** Citing test files runnable by Vitest (POSIX paths relative to root). */
  testFiles: string[];
  /** Citing QA/E2E/flow files (POSIX paths relative to root). */
  qaFiles: string[];
  /** Whether the story has at least one citing test or QA flow. */
  coverage: StoryCoverage;
}

const STORY_HEADING = /^Story:\s*/i;
const QA_FILE_PATTERN = /(?:^|\/)(?:qa|e2e|capture)\/|(?:\.qa(?:\.test)?|\.flow)\.[^/.]+$/;
const TEST_FILE_PATTERN = /\.(?:test|spec)\.[^/.]+$/;

/** Turn a spec path and story title into a filesystem-safe slug. */
export function slugifyStory(specFile: string, title: string): string {
  const specStem = specFile
    .replaceAll("\\", "/")
    .replace(/^[^/]+\//, "")
    .replace(/\.md$/i, "");
  const cleanTitle = title.replace(STORY_HEADING, "");
  const cleanPart = (value: string) => value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const left = cleanPart(specStem);
  const right = cleanPart(cleanTitle);
  return [left, right].filter(Boolean).join("--") || "story";
}

function stripLeadingCodeDir(file: string, dirs: readonly string[]): string {
  let best = "";
  for (const dir of dirs) {
    if (dir && file.startsWith(dir) && dir.length > best.length) best = dir;
  }
  return best ? file.slice(best.length) : file.replace(/^(?:(?:apps|packages|sites)\/[^/]+\/)/, "");
}

function isQaPath(file: string): boolean {
  return QA_FILE_PATTERN.test(file);
}

function isRunnableTestPath(file: string, dirs: readonly string[] = []): boolean {
  const local = stripLeadingCodeDir(file, dirs);
  if (isTestFile(local)) return true;
  if (/(?:^|\/)test\/drivers\//.test(file)) return false;
  return TEST_FILE_PATTERN.test(local);
}

function parsePnpmWorkspacePatterns(yamlText: string): string[] {
  const patterns: string[] = [];
  const lines = yamlText.split(/\r?\n/);
  let inPackages = false;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    if (indent === 0 && !(inPackages && /^-\s+/.test(trimmed))) {
      inPackages = /^packages\s*:/.test(trimmed);
      if (inPackages) {
        const inline = trimmed.replace(/^packages\s*:\s*/, "");
        if (inline.startsWith("[") && inline.endsWith("]")) {
          for (const part of inline.slice(1, -1).split(",")) {
            const cleaned = part.trim().replace(/^["']|["']$/g, "").replace(/\/+$/, "");
            if (cleaned) patterns.push(cleaned);
          }
          inPackages = false;
        }
      }
      continue;
    }
    if (!inPackages) continue;
    const match = /^-\s+(.+)$/.exec(trimmed);
    if (!match) continue;
    let value = match[1].trim();
    if (value.startsWith("'") || value.startsWith('"')) {
      const quote = value[0];
      const end = value.indexOf(quote, 1);
      value = end > 0 ? value.slice(1, end) : value.slice(1);
    } else {
      const comment = value.indexOf(" #");
      if (comment >= 0) value = value.slice(0, comment);
    }
    const cleaned = value.trim().replace(/^\.\//, "").replace(/\/+$/, "");
    if (cleaned) patterns.push(cleaned);
  }
  return patterns;
}

function globSegmentToRegex(segment: string): RegExp {
  const escaped = segment.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]");
  return new RegExp(`^${escaped}$`);
}

function globPathToRegex(pattern: string): RegExp {
  const parts = pattern.split("/").filter(Boolean).map((segment) => {
    if (segment === "**") return ".*";
    return segment.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]");
  });
  return new RegExp(`^${parts.join("/")}$`);
}

function expandWorkspacePattern(resolvedRoot: string, pattern: string): string[] {
  const segments = pattern.split("/").filter((s) => s && s !== ".");
  if (!segments.length || segments.some((s) => s === "..")) return [];
  const results: string[] = [];

  const walk = (absDir: string, relDir: string, index: number) => {
    if (index === segments.length) {
      if (relDir) results.push(relDir);
      return;
    }
    const seg = segments[index];
    if (seg === "**") {
      walk(absDir, relDir, index + 1);
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "node_modules") continue;
        const nextAbs = path.join(absDir, entry.name);
        const nextRel = relDir ? `${relDir}/${entry.name}` : entry.name;
        walk(nextAbs, nextRel, index);
      }
      return;
    }
    if (!seg.includes("*") && !seg.includes("?")) {
      const nextAbs = path.join(absDir, seg);
      if (fs.statSync(nextAbs, { throwIfNoEntry: false })?.isDirectory()) {
        walk(nextAbs, relDir ? `${relDir}/${seg}` : seg, index + 1);
      }
      return;
    }
    const matcher = globSegmentToRegex(seg);
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "node_modules") continue;
      if (!matcher.test(entry.name)) continue;
      const nextAbs = path.join(absDir, entry.name);
      const nextRel = relDir ? `${relDir}/${entry.name}` : entry.name;
      walk(nextAbs, nextRel, index + 1);
    }
  };

  walk(resolvedRoot, "", 0);
  return results;
}

function discoverPnpmWorkspaceDirs(resolvedRoot: string, specDir: string): string[] {
  const workspaceFile = path.join(resolvedRoot, "pnpm-workspace.yaml");
  if (!fs.existsSync(workspaceFile)) return [];
  let text: string;
  try { text = fs.readFileSync(workspaceFile, "utf8"); } catch { return []; }
  const patterns = parsePnpmWorkspacePatterns(text);
  const includes: string[] = [];
  const excludes: RegExp[] = [];
  for (const pattern of patterns) {
    if (pattern.startsWith("!")) {
      const clean = pattern.slice(1).replace(/^\.\//, "").replace(/\/+$/, "");
      if (clean) excludes.push(globPathToRegex(clean));
    } else {
      includes.push(pattern);
    }
  }
  const found = new Set<string>();
  for (const pattern of includes) {
    for (const rel of expandWorkspacePattern(resolvedRoot, pattern)) {
      if (excludes.some((re) => re.test(rel))) continue;
      const abs = path.join(resolvedRoot, rel);
      if (!fs.existsSync(path.join(abs, "package.json"))) continue;
      if (fs.existsSync(path.join(abs, specDir))) continue;
      found.add(`${rel}/`);
    }
  }
  return [...found];
}

export function discoverCodeDirs(root: string): string[] {
  const resolvedRoot = fs.realpathSync(path.resolve(root));
  const specDir = loadConfig(resolvedRoot).spec.dir;
  const dirs = new Set<string>(codeDirs(resolvedRoot));

  try {
    for (const { directory } of workspacePackages(resolvedRoot)) {
      const rel = path.relative(resolvedRoot, directory).split(path.sep).join("/");
      if (!rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) continue;
      if (fs.existsSync(path.join(directory, specDir))) continue;
      dirs.add(`${rel}/`);
    }
  } catch {
  }

  for (const rel of discoverPnpmWorkspaceDirs(resolvedRoot, specDir)) {
    dirs.add(rel);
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

export interface DiscoverStoriesOptions {
  /** Optional pre-parsed specs to avoid reparsing `spec/**\/*.md` twice. */
  specs?: readonly Spec[];
}

/**
 * Discover every `## Story:` heading across `spec/**\/*.md` and join it with all
 * citing source, test, and QA files across the root and monorepo workspace packages.
 */
export function discoverStories(root: string, options: DiscoverStoriesOptions = {}): QaStory[] {
  const resolvedRoot = fs.realpathSync(path.resolve(root));
  const specs = options.specs ?? (specFiles(resolvedRoot).length ? readSpecs(resolvedRoot) : []);
  if (!specs.length) return [];
  const byName = new Map(specs.map((spec) => [spec.name, spec]));
  const dirs = discoverCodeDirs(resolvedRoot);
  const citedByTarget = indexCitations(citations(resolvedRoot, dirs));

  const usedSlugs = new Map<string, number>();
  const stories: QaStory[] = [];

  for (const spec of specs) {
    if (isStd(spec.file) || isKind(spec)) continue;
    const specOwner = owner(resolvedRoot, spec.file);
    const importedSpecs = transitiveImportedSpecs(spec, byName);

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

      for (const file of [...citingFiles].sort()) {
        const qa = isQaPath(file);
        const test = isRunnableTestPath(file, dirs);
        if (qa) qaFiles.push(file);
        if (test) testFiles.push(file);
        if (!qa && !test) srcFiles.push(file);
      }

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

/** Match stories by exact `id`, `slug`, `title`, or case-insensitive substring query. */
export function findStories(stories: readonly QaStory[], query: string): QaStory[] {
  const needle = query.trim();
  if (!needle) return [...stories];

  const exactId = stories.filter((story) => story.id === needle);
  if (exactId.length) return exactId;

  const exactSlug = stories.filter((story) => story.slug === needle);
  if (exactSlug.length) return exactSlug;

  const exactTitle = stories.filter((story) => story.title.toLowerCase() === needle.toLowerCase());
  if (exactTitle.length) return exactTitle;

  const lower = needle.toLowerCase();
  return stories.filter((story) =>
    story.id.toLowerCase().includes(lower)
    || story.slug.toLowerCase().includes(lower)
    || story.title.toLowerCase().includes(lower)
    || story.spec.toLowerCase().includes(lower));
}
