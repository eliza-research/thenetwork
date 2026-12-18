import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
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

function isAgePolicyPath(normalized: string): boolean {
  if (!/\.(?:ts|tsx|md|dfy|sql|json)$/i.test(normalized)) return false;
  return normalized.split("/").some((segment) => {
    const stem = segment.replace(/\.(?:ts|tsx|md|dfy|sql|json)$/i, "");
    return (
      /(^|[._-])(?:ages?|teen(?:age|ager|agers)?|minors?|underage)(?=$|[._-])/i.test(stem) ||
      /^(?:[Aa]ges?|[Tt]een|[Mm]inor|[Uu]nder[Aa]ge)(?=[A-Z])/.test(stem) ||
      /(?:Age|Ages|Teen|Minor)(?=$|[A-Z])/.test(stem)
    );
  });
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
    isAgePolicyPath(normalized)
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
    lower === "packages/mock-services/emulators/manifest.json" ||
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
  requiredApprovals: number;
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
    requiredApprovals: tier === "Tier2Protected" ? 2 : 1,
    requiredCanarySoakHours: tier === "Tier0DraftFix" ? 24 : tier === "Tier1Routine" ? 48 : 72,
    autoMergeAllowed: false,
    protectedPaths,
    protectedConfigs,
    categories: [...categorySet],
  };
}

export interface CiTierGuardInput {
  changedPaths: readonly string[];
  diffText?: string;
  runtimeConfigDiffs?: readonly RuntimeConfigDiff[];
  isAutonomousPr?: boolean;
  isDraftPr?: boolean;
  humanApprovals?: number;
  tsOfficerApproved?: boolean;
  codeownersContent?: string;
}

export interface CiTierGuardResult {
  ok: boolean;
  code: string;
  reason: string;
  tier: ReviewTier;
  pathClass: AffectedPathClass;
  requiredApprovals: number;
  requiredCanarySoakHours: number;
  autoMergeAllowed: false;
  protectedPaths: string[];
  protectedConfigs: string[];
  categories: AffectedPathClass[];
  codeownersOk: boolean;
  missingCodeownersPaths: string[];
}

export const REQUIRED_CODEOWNERS_PATHS: readonly string[] = [
  "/spec/memberAge.md",
  "/spec/friendIntroAge.md",
  "/spec/automatedReview.md",
  "/packages/core/src/policy.ts",
  "/packages/core/src/guard.ts",
  "/packages/core/src/model-output-guard.ts",
  "/packages/platform/src/pg-store.ts",
  "/packages/sim/clef-fit.ts",
  "/packages/mcp/src/tools.ts",
  "/spec/lock.json",
  "/.github/workflows/",
  "/prompts/",
  "/weights/",
  "/packages/sim/run.ts",
];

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

/**
 * Verifies `.github/CODEOWNERS` covers all required Tier-2 immutable protected paths.
 */
export function verifyCodeownersCoverage(
  codeownersContent: string,
  requiredPaths: readonly string[] = REQUIRED_CODEOWNERS_PATHS,
): { ok: boolean; missing: string[] } {
  const activeLines = codeownersContent
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));

  const missing: string[] = [];
  for (const required of requiredPaths) {
    const normalizedReq = required.replace(/^\/+/, "").toLowerCase();
    const matched = activeLines.some((line) => {
      const [pattern, ...owners] = line.split(/\s+/);
      if (!pattern || owners.length === 0) return false;
      const normalizedPat = pattern.replace(/^\/+/, "").toLowerCase();
      return normalizedPat === normalizedReq;
    });
    if (!matched) {
      missing.push(required);
    }
  }
  return { ok: missing.length === 0, missing };
}

export function evaluateCiTierGuard(input: CiTierGuardInput): CiTierGuardResult {
  const extracted = input.diffText ? extractRuntimeConfigDiffsFromPatch(input.diffText, input.changedPaths) : [];
  const runtimeConfigDiffs = [...extracted, ...(input.runtimeConfigDiffs ?? [])];
  const classification = classifyAffectedPaths(input.changedPaths, runtimeConfigDiffs);

  const codeownersCheck =
    input.codeownersContent !== undefined
      ? verifyCodeownersCoverage(input.codeownersContent)
      : { ok: true, missing: [] };

  const isAutonomousPr = input.isAutonomousPr === true;
  const isDraftPr = input.isDraftPr === true;
  const humanApprovals = Math.max(0, Math.trunc(input.humanApprovals ?? 0));
  const tsOfficerApproved = input.tsOfficerApproved === true;

  if (!codeownersCheck.ok) {
    return {
      ok: false,
      code: "CODEOWNERS_INCOMPLETE",
      reason: `Missing required Tier-2 CODEOWNERS entries: ${codeownersCheck.missing.join(", ")}`,
      ...classification,
      codeownersOk: false,
      missingCodeownersPaths: codeownersCheck.missing,
    };
  }

  if (isAutonomousPr && !isDraftPr) {
    if (classification.tier === "Tier2Protected" && (humanApprovals < 2 || !tsOfficerApproved)) {
      return {
        ok: false,
        code: "TIER2_DUAL_SIGNOFF_REQUIRED",
        reason:
          "Autonomous PR touches Tier-2 immutable protected paths or runtime behavioral configs and requires 2-of-N human approvals (Maintainer + T&S/Compliance Officer).",
        ...classification,
        codeownersOk: true,
        missingCodeownersPaths: [],
      };
    }
    if (humanApprovals < classification.requiredApprovals) {
      return {
        ok: false,
        code: "HUMAN_SIGNOFF_REQUIRED",
        reason: `Zero unsupervised production auto-merge: ${classification.tier} autonomous PR must remain Draft or receive at least ${classification.requiredApprovals} human approval(s).`,
        ...classification,
        codeownersOk: true,
        missingCodeownersPaths: [],
      };
    }
  }

  return {
    ok: true,
    code: classification.tier === "Tier2Protected" ? "TIER2_GUARD_RECORDED" : "TIER_GUARD_OK",
    reason:
      classification.tier === "Tier2Protected"
        ? `Classified as Tier2Protected (${classification.categories.join(", ")}); requires 2-of-N Maintainer + T&S/Compliance Officer review and ${classification.requiredCanarySoakHours}h canary soak.`
        : `Classified as ${classification.tier}; requires ${classification.requiredApprovals}-of-N human approval and ${classification.requiredCanarySoakHours}h canary soak (auto-merge disabled).`,
    ...classification,
    codeownersOk: true,
    missingCodeownersPaths: [],
  };
}

function parseCliArgs(argv: readonly string[]) {
  let baseRef = "";
  let headRef = "HEAD";
  let pathsArg = "";
  let json = false;
  let autonomous = false;
  let draft = false;
  let approvals = 0;
  let tsApproved = false;
  let checkCodeowners = true;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--base") baseRef = argv[++i] ?? "";
    else if (arg === "--head") headRef = argv[++i] ?? "HEAD";
    else if (arg === "--paths") pathsArg = argv[++i] ?? "";
    else if (arg === "--json") json = true;
    else if (arg === "--autonomous") autonomous = true;
    else if (arg === "--draft") draft = true;
    else if (arg === "--approvals") approvals = Number(argv[++i] ?? "0");
    else if (arg === "--ts-approved") tsApproved = true;
    else if (arg === "--no-codeowners") checkCodeowners = false;
  }

  return { baseRef, headRef, pathsArg, json, autonomous, draft, approvals, tsApproved, checkCodeowners };
}

function readGitDiff(baseRef: string, headRef: string): { changedPaths: string[]; diffText: string } {
  const range = baseRef ? `${baseRef}...${headRef}` : `${headRef}~1..${headRef}`;
  try {
    const nameOutput = execFileSync("git", ["diff", "--name-only", range], { encoding: "utf8" });
    const changedPaths = nameOutput
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const diffText = execFileSync("git", ["diff", "-U0", range], {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    return { changedPaths, diffText };
  } catch {
    return { changedPaths: [], diffText: "" };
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
    const gitDiff = readGitDiff(base, args.headRef);
    changedPaths = gitDiff.changedPaths;
    diffText = gitDiff.diffText;
  }

  let codeownersContent: string | undefined;
  if (args.checkCodeowners) {
    codeownersContent = readFileSync(resolve(process.cwd(), ".github/CODEOWNERS"), "utf8");
  }

  const result = evaluateCiTierGuard({
    changedPaths,
    diffText,
    isAutonomousPr: args.autonomous || process.env.EVOLUTION_AUTONOMOUS_PR === "1",
    isDraftPr: args.draft || process.env.GITHUB_PR_DRAFT === "true",
    humanApprovals: args.approvals || Number(process.env.EVOLUTION_HUMAN_APPROVALS ?? "0"),
    tsOfficerApproved: args.tsApproved || process.env.EVOLUTION_TS_OFFICER_APPROVED === "1",
    codeownersContent,
  });

  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(
      `[ci-tier-guard] ${result.ok ? "PASS" : "BLOCK"} tier=${result.tier} class=${result.pathClass} approvals_required=${result.requiredApprovals} soak_h=${result.requiredCanarySoakHours} protected_paths=${result.protectedPaths.length} protected_configs=${result.protectedConfigs.length}`,
    );
    if (result.protectedPaths.length > 0) {
      console.log(`  protectedPaths: ${result.protectedPaths.join(", ")}`);
    }
    if (result.protectedConfigs.length > 0) {
      console.log(`  protectedConfigs: ${result.protectedConfigs.join(", ")}`);
    }
    if (!result.ok) {
      console.error(`  reason (${result.code}): ${result.reason}`);
    }
  }

  if (!result.ok) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
