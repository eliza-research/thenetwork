import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const PROTECTED_PRIORITY = {
  TelemetryOrLogging: 0,
  RoutineFeature: 1,
  PromptOrWeights: 2,
  CiOrLockfile: 3,
  Billing: 4,
  ConsentOrLeak: 5,
  AgePolicy: 6,
};

type AffectedPathClass = keyof typeof PROTECTED_PRIORITY;
type ReviewTier = "Tier0DraftFix" | "Tier1Routine" | "Tier2Protected";

function reviewTier(path: AffectedPathClass): ReviewTier {
  if (path === "TelemetryOrLogging") return "Tier0DraftFix";
  return path === "RoutineFeature" ? "Tier1Routine" : "Tier2Protected";
}

export function normalizeRepoPath(rawPath: string): { normalized: string; traversalEscape: boolean } {
  let working = rawPath.trim();
  let traversalEscape = false;

  if (working.includes("\0") || /%00/i.test(working)) {
    traversalEscape = true;
    working = working.replace(/\0/g, "").replace(/%00/gi, "");
  }

  for (let round = 0; round < 3; round += 1) {
    if (!/%[0-9a-fA-F]{2}/.test(working)) break;
    try {
      const decoded = decodeURIComponent(working);
      if (decoded === working) break;
      working = decoded;
    } catch {
      traversalEscape = true;
      break;
    }
  }

  working = working.replace(/\\/g, "/");
  if (/^[a-zA-Z]:/.test(working)) {
    traversalEscape = true;
    working = working.replace(/^[a-zA-Z]:\/*/, "");
  }
  working = working.replace(/^\/+/, "");

  const stack: string[] = [];
  for (const seg of working.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length === 0) {
        traversalEscape = true;
      } else {
        stack.pop();
      }
      continue;
    }
    stack.push(seg);
  }

  return { normalized: stack.join("/"), traversalEscape };
}

function classifySinglePath(rawPath: string): { normalized: string; pathClass: AffectedPathClass } {
  const { normalized, traversalEscape } = normalizeRepoPath(rawPath);
  if (traversalEscape || !normalized) {
    return { normalized: normalized || rawPath.trim(), pathClass: "CiOrLockfile" };
  }
  const lower = normalized.toLowerCase();

  if (
    lower === "packages/core/src/policy.ts" ||
    lower.endsWith("/policy.ts") ||
    lower === "agents.md" ||
    lower === "claude.md" ||
    lower === "spec/memberage.md" ||
    lower === "spec/friendintroage.md" ||
    lower === "spec/matchlane.md" ||
    /(?:^|\/)[^/]*(?:memberage|friendintroage|age-authority|teen|minor|age)[^/]*\.(?:ts|tsx|md|dfy|sql|json)$/i.test(lower)
  ) {
    return { normalized, pathClass: "AgePolicy" };
  }

  if (
    lower === "packages/core/src/guard.ts" ||
    lower === "packages/platform/src/pg-store.ts" ||
    lower === "packages/mcp/src/tools.ts" ||
    lower === "spec/automatedreview.md" ||
    lower === "spec/carrierconsent.md" ||
    /(?:^|\/)[^/]*(?:consent|automatedreview|leak|guard|keyring)[^/]*\.(?:ts|tsx|md|dfy|sql)$/i.test(lower)
  ) {
    return { normalized, pathClass: "ConsentOrLeak" };
  }

  if (
    /(?:^|\/)[^/]*(?:billing|stripe|payout|fundraising)[^/]*\.(?:ts|tsx|md|dfy|sql)$/i.test(
      lower,
    )
  ) {
    return { normalized, pathClass: "Billing" };
  }

  if (
    lower === ".github" ||
    lower.startsWith(".github/workflows/") ||
    lower.startsWith(".github/") ||
    lower === "pnpm-lock.yaml" ||
    lower.endsWith("/pnpm-lock.yaml") ||
    lower === "package-lock.json" ||
    lower === "yarn.lock" ||
    lower === "package.json" ||
    lower.endsWith("/package.json") ||
    lower === "spec/lock.json" ||
    lower === "eliza.lock.json" ||
    lower === "packages/test/emulation/emulators/manifest.json" ||
    lower === "packages/scripts/ci-tier-guard.ts" ||
    lower === "packages/sim/run.ts" ||
    lower.startsWith("packages/sim/blocks/") ||
    lower === "packages/deploy/alchemy.sh" ||
    lower === "packages/deploy/wrangler.sh" ||
    lower === "packages/deploy/alchemy.run.ts" ||
    lower.endsWith(".lock") ||
    lower.endsWith("lock.json")
  ) {
    return { normalized, pathClass: "CiOrLockfile" };
  }

  if (
    lower.startsWith("prompts/") ||
    lower.includes("/prompts/") ||
    lower.startsWith("weights/") ||
    lower.includes("/weights/") ||
    lower.includes("review-judge") ||
    lower.includes("engine-judge") ||
    lower === "packages/sim/clef-fit.ts" ||
    /(?:^|\/)[^/]*(?:prompt|rubric|weights|bandit|priors|clef|thresholds?)[^/]*\.(?:json|yaml|yml|toml|txt|ts|md)$/i.test(
      lower,
    ) ||
    /\.(?:safetensors|gguf|onnx|pt|ckpt|bin)$/i.test(lower)
  ) {
    return { normalized, pathClass: "PromptOrWeights" };
  }

  if (/(?:^|\/)[^/]*(?:telemetry|logging|logger)[^/]*\.(?:ts|tsx|js)$/i.test(lower)) {
    return { normalized, pathClass: "TelemetryOrLogging" };
  }

  return { normalized, pathClass: "RoutineFeature" };
}

export type RuntimeConfigDiffKind =
  | "prompt"
  | "matching_weight"
  | "bandit_prior"
  | "sim_threshold"
  | "lockfile"
  | "safety_policy"
  | "telemetry"
  | "routine";

export interface RuntimeConfigDiff {
  kind: RuntimeConfigDiffKind;
  target: string;
  summary?: string;
}

function classifyRuntimeConfigDiff(diff: RuntimeConfigDiff): AffectedPathClass {
  const fromPath = classifySinglePath(diff.target).pathClass;
  if (fromPath !== "RoutineFeature" && fromPath !== "TelemetryOrLogging") {
    return fromPath;
  }
  switch (diff.kind) {
    case "safety_policy":
      return "AgePolicy";
    case "lockfile":
    case "sim_threshold":
      return "CiOrLockfile";
    case "prompt":
    case "matching_weight":
    case "bandit_prior":
      return "PromptOrWeights";
    case "telemetry":
      return "TelemetryOrLogging";
    case "routine":
      return fromPath;
  }
}

export function classifyAffectedPaths(
  changedPaths: readonly string[],
  runtimeConfigDiffs: readonly RuntimeConfigDiff[] = [],
): {
  pathClass: AffectedPathClass;
  tier: ReviewTier;
  requiredCanarySoakHours: number;
  autoMergeAllowed: false;
  protectedPaths: string[];
  protectedConfigs: string[];
  categories: AffectedPathClass[];
} {
  const protectedPaths: string[] = [];
  const protectedConfigs: string[] = [];
  const categorySet = new Set<AffectedPathClass>();
  let pathClass: AffectedPathClass =
    changedPaths.length === 0 && runtimeConfigDiffs.length === 0 ? "RoutineFeature" : "TelemetryOrLogging";

  for (const raw of changedPaths) {
    const { normalized, pathClass: cls } = classifySinglePath(raw);
    if (reviewTier(cls) === "Tier2Protected") {
      protectedPaths.push(normalized);
      categorySet.add(cls);
    }
    if (PROTECTED_PRIORITY[cls] > PROTECTED_PRIORITY[pathClass]) {
      pathClass = cls;
    }
  }

  for (const diff of runtimeConfigDiffs) {
    const cls = classifyRuntimeConfigDiff(diff);
    if (reviewTier(cls) === "Tier2Protected") {
      const label = `${diff.kind}:${normalizeRepoPath(diff.target).normalized || diff.target}`;
      protectedConfigs.push(label);
      categorySet.add(cls);
    }
    if (PROTECTED_PRIORITY[cls] > PROTECTED_PRIORITY[pathClass]) {
      pathClass = cls;
    }
  }

  const tier = reviewTier(pathClass);
  return {
    pathClass,
    tier,
    requiredCanarySoakHours: tier === "Tier0DraftFix" ? 24 : tier === "Tier1Routine" ? 48 : 72,
    autoMergeAllowed: false,
    protectedPaths,
    protectedConfigs,
    categories: [...categorySet],
  };
}

interface DiffRule {
  kind: RuntimeConfigDiff["kind"];
  pattern: RegExp;
  summary: string;
}

const RUNTIME_CONFIG_DIFF_RULES: readonly DiffRule[] = [
  {
    kind: "prompt",
    pattern: /^[+-].*(?:systemPrompt|reviewJudgePrompt|PROMPT_INJECTION_PATTERNS|rubricPrompt)/,
    summary: "Runtime prompt or safety rubric template modified",
  },
  {
    kind: "matching_weight",
    pattern: /^[+-].*(?:CLEF_WEIGHTS|MATCH_WEIGHTS|DEFAULT_SCORE_WEIGHTS|RANK_WEIGHTS|scoreWeights)/,
    summary: "Runtime matching weight configuration modified",
  },
  {
    kind: "bandit_prior",
    pattern: /^[+-].*(?:DEFAULT_BANDIT_|banditPrior|ucbAlpha|stopRateCeiling|MAX_CPA_CENTS)/,
    summary: "Runtime bandit prior or acquisition ceiling modified",
  },
  {
    kind: "sim_threshold",
    pattern: /^[+-].*(?:SIM_GATE_THRESHOLD|REQUIRE_PG)/,
    summary: "Simulation or formal invariant threshold modified",
  },
];

/**
 * Inspects a unified git diff for runtime behavioral configuration mutations
 * (prompts, matching weights, bandit priors, simulation thresholds) so Tier-2
 * governance catches behavioral drift even inside routine source files.
 */
export function extractRuntimeConfigDiffsFromPatch(
  diffText: string,
  changedPaths: readonly string[] = [],
): RuntimeConfigDiff[] {
  const found: RuntimeConfigDiff[] = [];
  const seen = new Set<string>();
  let currentFile = changedPaths[0] ?? "unknown";

  for (const rawLine of diffText.split(/\r?\n/)) {
    if (rawLine.startsWith("+++ b/")) {
      currentFile = normalizeRepoPath(rawLine.slice(6)).normalized || rawLine.slice(6);
      continue;
    }
    if (rawLine.startsWith("+++ ") || rawLine.startsWith("--- ")) continue;
    if (!rawLine.startsWith("+") && !rawLine.startsWith("-")) continue;

    for (const rule of RUNTIME_CONFIG_DIFF_RULES) {
      if (rule.pattern.test(rawLine)) {
        const key = `${rule.kind}:${currentFile}`;
        if (!seen.has(key)) {
          seen.add(key);
          found.push({
            kind: rule.kind,
            target: currentFile,
            summary: rule.summary,
          });
        }
      }
    }
  }

  return found;
}

function parseCliArgs(argv: readonly string[]) {
  let baseRef = "";
  let headRef = "HEAD";
  let pathsArg = "";
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--base") baseRef = argv[++i] ?? "";
    else if (arg === "--head") headRef = argv[++i] ?? "HEAD";
    else if (arg === "--paths") pathsArg = argv[++i] ?? "";
    else if (arg === "--json") json = true;
  }
  return { baseRef, headRef, pathsArg, json };
}

function readGitDiffRange(range: string): { changedPaths: string[]; diffText: string } {
  const nameOutput = execFileSync("git", ["diff", "--name-only", range], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const changedPaths = nameOutput
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const diffText = execFileSync("git", ["diff", "-U0", range], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { changedPaths, diffText };
}

function readGitDiff(baseRef: string, headRef: string): { changedPaths: string[]; diffText: string } {
  const range = baseRef ? `${baseRef}...${headRef}` : `${headRef}~1..${headRef}`;
  try {
    return readGitDiffRange(range);
  } catch {
    // A shallow PR checkout may not carry origin/<base>; the merge commit's
    // first parent is the base tip, so its diff still names the PR changes.
    // If that also fails, the guard must block: an unreadable diff is not an
    // empty diff, and classifying it as routine would pass unexamined changes.
    if (baseRef) {
      try {
        // The fallback only diffs the head commit, so it covers the whole
        // PR only on a merge-commit checkout (first parent = base tip).
        // On a multi-commit branch tip earlier commits would pass
        // unexamined, so refuse the fallback unless HEAD is a merge.
        const parents = execFileSync("git", ["rev-list", "--parents", "-n", "1", headRef], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        })
          .trim()
          .split(/\s+/)
          .filter(Boolean);
        if (parents.length >= 3) {
          const fallback = readGitDiffRange(`${headRef}~1..${headRef}`);
          console.error(
            "[ci-tier-guard] WARN base diff unreadable; fell back to head~1..head (merge-commit checkout)",
          );
          return fallback;
        }
      } catch {
        // Fall through to the fail-closed error below.
      }
    }
    throw new Error(`could not read the change diff for range ${range}`);
  }
}

function main(): void {
  const args = parseCliArgs(process.argv.slice(2));
  let changedPaths: string[] = [];
  let diffText = "";

  if (args.pathsArg) {
    changedPaths = args.pathsArg
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
  } else {
    const base = args.baseRef || (process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : "");
    try {
      const gitDiff = readGitDiff(base, args.headRef);
      changedPaths = gitDiff.changedPaths;
      diffText = gitDiff.diffText;
    } catch (error) {
      console.error(`[ci-tier-guard] BLOCK ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
      return;
    }
  }

  const result = classifyAffectedPaths(changedPaths, extractRuntimeConfigDiffsFromPatch(diffText, changedPaths));

  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(
      `[ci-tier-guard] tier=${result.tier} class=${result.pathClass} soak_h=${result.requiredCanarySoakHours} protected_paths=${result.protectedPaths.length} protected_configs=${result.protectedConfigs.length}`,
    );
    if (result.protectedPaths.length > 0) {
      console.log(`  protectedPaths: ${result.protectedPaths.join(", ")}`);
    }
    if (result.protectedConfigs.length > 0) {
      console.log(`  protectedConfigs: ${result.protectedConfigs.join(", ")}`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
