import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findBin } from "../run.ts";
import { codeDirOf } from "../util.ts";
import {
  clearQaCache,
  computeStoryFingerprint,
  planQa,
  recordQaReceipt,
  type QaPlan,
  type QaPlanEntry,
  type QaReceipt,
  type QaReceiptStatus,
} from "./cache.ts";
import { writeEvidenceBundle } from "./evidence.ts";
import { discoverCodeDirs, discoverStories, findStories, type QaStory } from "./stories.ts";

export interface QaCliIo {
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

export const QA_USAGE = `usage: vibestack qa <command> [options]

Story-driven cached QA engine keyed to spec/**/*.md stories.

  plan [--changed] [--base <ref>] [--story <query>] [--all] [--branch <name>] [--summary] [--json]
      Show per-story QA cache status (cached, stale, failed, new, uncovered) and
      which stories/tests would run. Use --summary for compact output without the full stories array.

  run [--changed] [--base <ref>] [--story <query>] [--all] [--no-cache] [--branch <name>] [--json]
      Execute Vitest only on test files linked to selected non-cached stories,
      recording pass/fail receipts in .cache/qa/receipts.json and writing
      structured failure evidence bundles under .cache/qa/evidence/.

  record --story <id-or-query> --status <pass|fail> [--evidence <path>] [--note <text>] [--branch <name>] [--json]
      Record an exploratory or visual QA receipt keyed to the story's current fingerprint.

  status [--branch <name>] [--summary] [--json]
      Show story coverage and cache hit/stale/failed/new/uncovered breakdown.

  clean [--json]
      Clear .cache/qa/ receipts and evidence bundles.`;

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
  fileResults: Map<string, { passed: boolean; messages: string[] }>;
}

function toPosix(rel: string): string {
  return rel.split(path.sep).join("/");
}

const DEDICATED_VITEST_CONFIG_NAMES = [
  "vitest.config.ts",
  "vitest.config.mts",
  "vitest.config.cts",
  "vitest.config.js",
  "vitest.config.mjs",
  "vitest.config.cjs",
  "vitest.workspace.ts",
  "vitest.workspace.js",
];

const VITE_CONFIG_NAMES = [
  "vite.config.ts",
  "vite.config.mts",
  "vite.config.js",
  "vite.config.mjs",
];

function findVitestConfigFile(dir: string): string | undefined {
  for (const name of DEDICATED_VITEST_CONFIG_NAMES) {
    const full = path.join(dir, name);
    if (fs.existsSync(full)) return full;
  }
  for (const name of VITE_CONFIG_NAMES) {
    const full = path.join(dir, name);
    if (!fs.existsSync(full)) continue;
    try {
      const text = fs.readFileSync(full, "utf8");
      if (/\bvitest\b|\btest\s*:/.test(text)) return full;
    } catch {
    }
  }
  return undefined;
}

function hasVitestConfig(dir: string): boolean {
  return findVitestConfigFile(dir) !== undefined;
}

interface RootVitestProjectsInfo {
  hasProjects: boolean;
  excludePatterns: RegExp[];
}

function globToRegExp(glob: string): RegExp {
  const normalized = glob.replaceAll("\\", "/").replace(/^\.\//, "");
  let pattern = "";
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        pattern += ".*";
        i++;
        if (normalized[i + 1] === "/") i++;
      } else {
        pattern += "[^/]*";
      }
    } else if (ch === "?") {
      pattern += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      pattern += `\\${ch}`;
    } else {
      pattern += ch;
    }
  }
  return new RegExp(`^${pattern}$`);
}

function readRootVitestProjectsInfo(root: string): RootVitestProjectsInfo {
  const configFile = findVitestConfigFile(root);
  if (!configFile) return { hasProjects: false, excludePatterns: [] };
  let text: string;
  try {
    text = fs.readFileSync(configFile, "utf8");
  } catch {
    return { hasProjects: false, excludePatterns: [] };
  }
  const hasProjects = /\bprojects\s*:/.test(text) || path.basename(configFile).startsWith("vitest.workspace.");
  const excludePatterns: RegExp[] = [];
  for (const match of text.matchAll(/\bexclude\s*:\s*\[([^\]]*)\]/g)) {
    for (const strMatch of match[1].matchAll(/["']([^"']+)["']/g)) {
      excludePatterns.push(globToRegExp(strMatch[1]));
    }
  }
  return { hasProjects, excludePatterns };
}

function findAncestorVitestConfigPrefix(root: string, file: string): string | undefined {
  let dir = path.posix.dirname(file.replaceAll("\\", "/"));
  while (dir && dir !== "." && dir !== "/") {
    const absDir = path.join(root, dir);
    if (hasVitestConfig(absDir)) return `${dir}/`;
    const parent = path.posix.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

function matchingCodeDirPrefix(file: string, dirs: readonly string[]): string {
  let best = "";
  for (const dir of dirs) {
    if (dir && file.startsWith(dir) && dir.length > best.length) best = dir;
  }
  return best || codeDirOf(file);
}

async function runVitestBatch(
  root: string,
  pkgDir: string,
  relTestFiles: readonly string[],
): Promise<VitestRunOutcome> {
  const vitestBin = findBin("vitest", pkgDir) ?? findBin("vitest", root);
  if (!vitestBin) {
    throw new Error("vitest is not installed; run pnpm install");
  }

  const reportDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-qa-vitest-"));
  const reportFile = path.join(reportDir, "report.json");
  const started = performance.now();

  try {
    const result = await new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(
        vitestBin,
        ["run", "--reporter=json", "--outputFile", reportFile, ...relTestFiles],
        {
          cwd: pkgDir,
          env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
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

    if (fs.existsSync(reportFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(reportFile, "utf8")) as { testResults?: VitestJsonFileResult[] };
        for (const item of parsed.testResults ?? []) {
          if (!item.name) continue;
          let realFile = item.name;
          try { realFile = fs.realpathSync(item.name); } catch { /* keep raw path */ }
          const key = toPosix(path.relative(realRoot, realFile));
          const messages: string[] = [];
          if (item.message) messages.push(item.message.trim());
          for (const assertion of item.assertionResults ?? []) {
            if (assertion.status === "failed") {
              const title = assertion.fullName || assertion.title || "failed test";
              const details = assertion.failureMessages?.join("\n").trim();
              messages.push(details ? `${title}: ${details}` : title);
            }
          }
          fileResults.set(key, { passed: item.status === "passed", messages });
        }
      } catch {
        // Fall back to process exit code below.
      }
    }

    return {
      exitCode: result.exitCode,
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
    `${title} (branch: ${plan.branch})`,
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
 * CLI handler for `vibestack qa <plan|run|record|status|clean>`.
 * Returns the process exit code (0 on success, 1 on failure/invalid usage).
 */
export async function runQaCommand(
  args: readonly string[],
  root = process.cwd(),
  io: QaCliIo = {},
): Promise<number> {
  const out = io.stdout ?? ((text: string) => { process.stdout.write(text); });
  const err = io.stderr ?? ((text: string) => { process.stderr.write(text); });
  const [subcommand, ...rest] = args;
  const wantsJson = args.includes("--json");
  const fail = (message: string): number => {
    if (wantsJson) out(`${JSON.stringify({ ok: false, error: message }, null, 2)}\n`);
    else err(`${message}\n`);
    return 1;
  };

  if (!subcommand || subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
    out(`${QA_USAGE}\n`);
    return 0;
  }

  let flags: ParsedFlags;
  try {
    flags = parseFlags(rest);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }

  const targetRoot = flags.positionals[0] ? path.resolve(root, flags.positionals[0]) : path.resolve(root);

  try {
    if (subcommand === "plan") {
      const plan = planQa(targetRoot, {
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
      const plan = planQa(targetRoot, { all: true, branch: flags.branch });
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
      const stories = discoverStories(targetRoot);
      const matches = findStories(stories, flags.story);
      if (matches.length === 0) {
        return fail(`no story matched "${flags.story}"`);
      }
      if (matches.length > 1) {
        return fail(`multiple stories matched "${flags.story}": ${matches.map((m) => m.id).join(", ")}`);
      }
      const story = matches[0];
      const fp = computeStoryFingerprint(targetRoot, story);
      const receipt = recordQaReceipt(targetRoot, {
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
      const plan = planQa(targetRoot, {
        changed: flags.changed,
        base: flags.base,
        story: flags.story,
        all: flags.all,
        branch: flags.branch,
      });

      const runnableStories = (flags.noCache && flags.changed && !flags.all
        ? plan.stories.filter((entry) => entry.selected || entry.changedFiles.length > 0)
        : plan.selectedStories
      ).filter(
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
          plan: serializePlan(plan),
        };
        if (flags.json) {
          out(`${JSON.stringify(payload, null, 2)}\n`);
        } else {
          out(`qa run: skipped Vitest (${plan.summary.cached} cached, ${plan.summary.uncovered} uncovered, 0 test files selected) in ${durationMs}ms\n`);
        }
        return 0;
      }

      const rootHasConfig = hasVitestConfig(plan.root);
      const rootProjects = readRootVitestProjectsInfo(plan.root);
      const discoveredDirs = discoverCodeDirs(plan.root);
      const batchPrefixFor = (file: string): string => {
        const excluded = rootProjects.excludePatterns.some((re) => re.test(file));
        const prefix = matchingCodeDirPrefix(file, discoveredDirs);
        if (excluded) {
          if (prefix && hasVitestConfig(path.join(plan.root, prefix))) return prefix;
          const ancestor = findAncestorVitestConfigPrefix(plan.root, file);
          if (ancestor) return ancestor;
          return prefix;
        }
        if (!prefix) return "";
        if (rootProjects.hasProjects) return "";
        const pkgDir = path.join(plan.root, prefix);
        if (!hasVitestConfig(pkgDir) && rootHasConfig) return "";
        return prefix;
      };

      const byCodeDir = new Map<string, string[]>();
      for (const file of testFiles) {
        const prefix = batchPrefixFor(file);
        const list = byCodeDir.get(prefix);
        if (list) list.push(file);
        else byCodeDir.set(prefix, [file]);
      }

      const allFileResults = new Map<string, { passed: boolean; messages: string[] }>();
      const batchOutcomes = new Map<string, VitestRunOutcome>();

      for (const [prefix, files] of [...byCodeDir.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        const pkgDir = prefix ? path.join(plan.root, prefix) : plan.root;
        const pkgRelFiles = files.map((file) => prefix ? file.slice(prefix.length) : file);
        const outcome = await runVitestBatch(plan.root, pkgDir, pkgRelFiles);
        batchOutcomes.set(prefix, outcome);
        for (const [file, res] of outcome.fileResults) {
          allFileResults.set(file, res);
        }
      }

      const recorded: QaReceipt[] = [];
      const evidence: Array<{ storyId: string; summaryPath: string }> = [];
      let failedCount = 0;

      for (const entry of runnableStories) {
        const storyMessages: string[] = [];
        let storyPassed = true;
        let storyDurationMs = 0;

        for (const testFile of entry.story.testFiles) {
          const prefix = batchPrefixFor(testFile);
          const batch = batchOutcomes.get(prefix);
          if (batch) storyDurationMs = Math.max(storyDurationMs, batch.durationMs);
          const fileRes = allFileResults.get(testFile);
          if (fileRes) {
            if (!fileRes.passed) {
              storyPassed = false;
              storyMessages.push(...fileRes.messages);
            }
          } else {
            storyPassed = false;
            storyMessages.push(`${testFile}: test file was not executed by Vitest`);
            const fallbackMsg = `${batch?.stderr ?? ""}\n${batch?.stdout ?? ""}`.trim().slice(-2000);
            if (fallbackMsg) storyMessages.push(fallbackMsg);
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

        const receipt = recordQaReceipt(plan.root, {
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
      const ok = failedCount === 0;
      const payload = {
        ok,
        skipped: false,
        durationMs,
        ranTestFiles: testFiles,
        recorded,
        evidence,
        plan: serializePlan(plan),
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
