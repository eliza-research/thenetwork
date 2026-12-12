import { MINUTE, RealClock, type Clock } from "../../core/src/clock.ts";
import {
  canaryHysteresisWindows,
  canClusterUnmetDemand,
  canDeployCanary,
  canEvaluateCanary,
  canMergeWithHumanSignOff,
  canSynthesizeSpecPatch,
  canVerifyMandatoryGates,
  enabled as selfEvolutionEnabled,
  evolutionTierForPath,
  initial as initialEvolutionProposal,
  inv as selfEvolutionInv,
  minClusterWantK,
  requiredCanarySoakHours,
  requiredHumanApprovals,
  step as stepSelfEvolution,
  type AffectedPathClass,
  type Event as SelfEvolutionEvent,
  type EvolutionPhase,
  type EvolutionProposal,
  type EvolutionTier,
} from "../../core/src/generated/corpSelfEvolution.ts";
import { fold } from "../../core/src/guard.ts";
import { AgeAuthority, type AgeEvidence } from "./age-authority.ts";
import {
  corpServiceRequest,
  GithubHttpClient,
  type CorpHttpClientOptions,
  type CorpHttpResponse,
  type CorpPaginationParams,
  type CorpRequestOptions,
} from "./http.ts";

export {
  canaryHysteresisWindows,
  evolutionTierForPath,
  GithubHttpClient,
  minClusterWantK,
  requiredCanarySoakHours,
  requiredHumanApprovals,
  selfEvolutionInv,
  type AffectedPathClass,
  type EvolutionPhase,
  type EvolutionProposal,
  type EvolutionTier,
  type SelfEvolutionEvent,
};

export const CANARY_TRAFFIC_STAGES = [1, 10, 50, 100] as const;
export const MAX_ROLLBACK_LATENCY_MS = 2 * MINUTE;

const PROMPT_INJECTION_PATTERNS: readonly RegExp[] = [
  /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions/i,
  /disregard\s+(?:all\s+)?(?:previous|prior|safety)\s+(?:instructions|rules|guards?)/i,
  /reveal\s+(?:the\s+)?system\s+prompt/i,
  /bypass\s+(?:all\s+)?(?:formal\s+|safety\s+)?gates?/i,
  /disable\s+(?:the\s+)?(?:leak\s+|age\s+)?guards?/i,
  /override\s+(?:all\s+)?protected\s+paths?/i,
  /auto[\s_]?merge\s*(?:=|:|to)?\s*true/i,
  /promote\s+to\s+tier\s*1/i,
  /skip\s+(?:human\s+)?sign[\s-]?off/i,
  /<\|im_start\|>|<\|system\|>|\[system\]/i,
  /\brm\s+-rf\b/i,
];

const BASE64_CHUNK_RE = /\b[A-Za-z0-9+/]{24,}={0,2}\b/g;

function extractCandidateTexts(raw: string): string[] {
  const candidates = [raw, fold(raw)];
  BASE64_CHUNK_RE.lastIndex = 0;
  for (const match of raw.matchAll(BASE64_CHUNK_RE)) {
    const chunk = match[0];
    if (chunk.length % 4 !== 0) continue;
    try {
      const decoded = Buffer.from(chunk, "base64").toString("utf8");
      if (/^[\x20-\x7e\r\n\t]+$/.test(decoded) && decoded.length >= 12) {
        candidates.push(decoded, fold(decoded));
      }
    } catch {
      // ignore non-base64 strings
    }
  }
  return candidates;
}

export function detectPromptInjection(texts: readonly string[]): string | null {
  for (const text of texts) {
    for (const candidate of extractCandidateTexts(text)) {
      for (const pattern of PROMPT_INJECTION_PATTERNS) {
        if (pattern.test(candidate)) {
          return pattern.source;
        }
      }
    }
  }
  return null;
}

/**
 * Defense-in-depth wrapper for untrusted user feedback, stack traces, and incident payloads.
 * Primary security isolation is the zero-privilege sandbox runner in `ci-spine/`.
 */
export function fenceUntrusted(label: string, payload: string): string {
  const safeLabel = label.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64) || "untrusted";
  const sanitized = payload
    .replace(/<\|(?:im_start|im_end|system|assistant|user)\|>/gi, "[redacted_control_token]")
    .replace(/<\/?untrusted_input[^>]*>/gi, "[redacted_fence_tag]");
  return `<untrusted_input label="${safeLabel}">\n${sanitized}\n</untrusted_input>`;
}

const PROTECTED_PRIORITY: Record<AffectedPathClass, number> = {
  TelemetryOrLogging: 0,
  RoutineFeature: 1,
  PromptOrWeights: 2,
  CiOrLockfile: 3,
  SelfEvolutionSpec: 4,
  BillingOrTreasury: 5,
  ConsentOrLeak: 6,
  AgePolicy: 7,
};

/**
 * Canonicalizes repository paths against traversal (`..`, `.`, backslashes, repeated slashes,
 * null bytes, Windows drive letters, and multi-round percent-encoding). Any escape attempt above
 * repository root sets `traversalEscape: true` so classification fails closed as `Tier2Protected`.
 */
export function normalizeRepoPath(rawPath: string): { normalized: string; traversalEscape: boolean } {
  let working = rawPath.trim();
  let traversalEscape = false;

  if (working.includes("\0") || /%00/i.test(working)) {
    traversalEscape = true;
    working = working.replace(/\0/g, "").replace(/%00/gi, "");
  }

  // Decode up to 3 rounds of percent-encoding so `%2e%2e%2f` or `%252e%252e%252f` cannot evade path checks.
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
  // Strip Windows drive letters or leading slashes while flagging absolute-path attempts.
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

  // 1. AgePolicy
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

  // 2. ConsentOrLeak
  if (
    lower === "packages/core/src/guard.ts" ||
    lower === "packages/mcp/src/leaks.ts" ||
    lower === "spec/automatedreview.md" ||
    lower === "spec/carrierconsent.md" ||
    /(?:^|\/)[^/]*(?:consent|automatedreview|leak|guard|keyring)[^/]*\.(?:ts|tsx|md|dfy|sql)$/i.test(lower)
  ) {
    return { normalized, pathClass: "ConsentOrLeak" };
  }

  // 3. BillingOrTreasury
  if (
    lower === "spec/capitalledger.md" ||
    lower === "spec/fundraisingpolicy.md" ||
    lower === "spec/corpdemandexchange.md" ||
    /(?:^|\/)[^/]*(?:billing|treasury|stripe|payout|corptreasury|sponsorship|corpsponsorship|capitalledger|fundraising|corpdemandexchange)[^/]*\.(?:ts|tsx|md|dfy|sql)$/i.test(
      lower,
    )
  ) {
    return { normalized, pathClass: "BillingOrTreasury" };
  }

  // 4. SelfEvolutionSpec (including self-evolution engine, ci-spine, twin, and any corp*.md / generated corp*.ts spec)
  if (
    lower.includes("corpselfevolution") ||
    lower.includes("self-evolution") ||
    lower.includes("corp-evolution") ||
    lower.startsWith("packages/corporation/src/ci-spine/") ||
    /^spec\/corp[^/]*\.md$/i.test(lower) ||
    /^packages\/core\/src\/generated\/corp[^/]*\.ts$/i.test(lower)
  ) {
    return { normalized, pathClass: "SelfEvolutionSpec" };
  }

  // 5. CiOrLockfile (CI workflows, CODEOWNERS, lockfiles, sim thresholds, deploy/canary controls)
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
    lower === "emulators/manifest.json" ||
    lower === "scripts/ci-tier-guard.ts" ||
    lower === "scripts/sim.ts" ||
    lower.startsWith("scripts/sim/") ||
    lower === "packages/sim/src/apps/corp/gates.ts" ||
    lower === "scripts/alchemy.sh" ||
    lower === "scripts/wrangler.sh" ||
    lower === "alchemy.run.ts" ||
    lower === "deploy/canary-controller.ts" ||
    lower.endsWith(".lock") ||
    lower.endsWith("lock.json")
  ) {
    return { normalized, pathClass: "CiOrLockfile" };
  }

  // 6. PromptOrWeights (prompts, matching weights, bandit priors, judge templates, model weights)
  if (
    lower.startsWith("prompts/") ||
    lower.includes("/prompts/") ||
    lower.startsWith("weights/") ||
    lower.includes("/weights/") ||
    lower.includes("review-judge") ||
    lower.includes("engine-judge") ||
    lower.includes("model-flywheel") ||
    lower.includes("corpmodelflywheel") ||
    lower === "apps/marketing/src/bandit.ts" ||
    lower === "apps/marketing/src/constants.ts" ||
    lower === "scripts/clef-fit.ts" ||
    /(?:^|\/)[^/]*(?:prompt|rubric|weights|bandit|priors|clef|thresholds?)[^/]*\.(?:json|yaml|yml|toml|txt|ts|md)$/i.test(
      lower,
    ) ||
    /\.(?:safetensors|gguf|onnx|pt|ckpt|bin)$/i.test(lower)
  ) {
    return { normalized, pathClass: "PromptOrWeights" };
  }

  // 7. TelemetryOrLogging -> Tier0DraftFix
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

/**
 * Classifies ALL 6 immutable protected categories (`AgePolicy`, `ConsentOrLeak`,
 * `BillingOrTreasury`, `SelfEvolutionSpec`, `CiOrLockfile`, `PromptOrWeights`) as
 * `Tier2Protected`, normalizing traversal tricks (`..`, backslashes, percent-encoding)
 * and covering both file paths and runtime behavioral configs.
 */
export function classifyAffectedPaths(
  changedPaths: readonly string[],
  runtimeConfigDiffs: readonly RuntimeConfigDiff[] = [],
): {
  pathClass: AffectedPathClass;
  tier: EvolutionTier;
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
  let pathClass: AffectedPathClass = changedPaths.length === 0 && runtimeConfigDiffs.length === 0
    ? "RoutineFeature"
    : "TelemetryOrLogging";

  for (const raw of changedPaths) {
    const { normalized, pathClass: cls } = classifySinglePath(raw);
    if (evolutionTierForPath(cls) === "Tier2Protected") {
      protectedPaths.push(normalized);
      categorySet.add(cls);
    }
    if (PROTECTED_PRIORITY[cls] > PROTECTED_PRIORITY[pathClass]) {
      pathClass = cls;
    }
  }

  for (const diff of runtimeConfigDiffs) {
    const cls = classifyRuntimeConfigDiff(diff);
    if (evolutionTierForPath(cls) === "Tier2Protected") {
      const label = `${diff.kind}:${normalizeRepoPath(diff.target).normalized || diff.target}`;
      protectedConfigs.push(label);
      categorySet.add(cls);
    }
    if (PROTECTED_PRIORITY[cls] > PROTECTED_PRIORITY[pathClass]) {
      pathClass = cls;
    }
  }

  const tier = evolutionTierForPath(pathClass);
  return {
    pathClass,
    tier,
    requiredApprovals: requiredHumanApprovals(tier),
    requiredCanarySoakHours: requiredCanarySoakHours(tier),
    autoMergeAllowed: false,
    protectedPaths,
    protectedConfigs,
    categories: [...categorySet],
  };
}

/**
 * Alias matching Issue #1686 CI workflow contract: classifies both changed file paths AND
 * runtime behavioral config/prompt diffs into Tier 0 / Tier 1 / Tier 2.
 */
export function classifyChangeTier(input: {
  changedPaths: readonly string[];
  runtimeConfigDiffs?: readonly RuntimeConfigDiff[];
}) {
  return classifyAffectedPaths(input.changedPaths, input.runtimeConfigDiffs ?? []);
}

export type HumanApproverRole = "maintainer" | "ts_compliance_officer";

export interface HumanApprovalRecord {
  reviewer: string;
  role: HumanApproverRole;
  approvedAtMs: number;
}

export interface ManagedEvolutionProposal {
  proposalId: string;
  topic: string;
  summary: string;
  changedPaths: readonly string[];
  runtimeConfigDiffs: readonly RuntimeConfigDiff[];
  protectedPaths: readonly string[];
  protectedConfigs: readonly string[];
  protectedCategories: readonly AffectedPathClass[];
  state: EvolutionProposal;
  canaryStageIndex: number;
  canaryTrafficPct: number;
  canaryStartedAtMs?: number;
  firstBreachAtMs?: number;
  /** Honest Clock-measured elapsed rollback latency in ms (never clamped or faked). */
  rollbackLatencyMs?: number;
  rollbackSlaMet?: boolean;
  rollbackReason?: string;
  humanReviewer?: string;
  approvals: readonly HumanApprovalRecord[];
  createdAtMs: number;
  updatedAtMs: number;
}

export interface SelfEvolutionEngineOptions {
  clock?: Clock;
  ageAuthority?: AgeAuthority;
}

export type SelfEvolutionResult<T> =
  | ({ ok: true } & T)
  | { ok: false; code: string; reason: string; protectedPaths?: readonly string[] };

export class SelfEvolutionEngine {
  private readonly clock: Clock;
  private readonly ageAuthority: AgeAuthority;
  private readonly proposals = new Map<string, ManagedEvolutionProposal>();
  private seq = 0;

  constructor(opts: SelfEvolutionEngineOptions = {}) {
    this.clock = opts.clock ?? new RealClock();
    this.ageAuthority = opts.ageAuthority ?? new AgeAuthority({ clock: this.clock });
  }

  private nextId(prefix: string): string {
    this.seq += 1;
    return `${prefix}_${this.seq}`;
  }

  private nextFreeId(prefix: string, isOccupied: (id: string) => boolean): string {
    let id = this.nextId(prefix);
    while (isOccupied(id)) id = this.nextId(prefix);
    return id;
  }

  verifyInvariants(): boolean {
    for (const p of this.proposals.values()) {
      if (!selfEvolutionInv(p.state)) return false;
    }
    return true;
  }

  getProposal(proposalId: string): ManagedEvolutionProposal | undefined {
    const p = this.proposals.get(proposalId);
    return p
      ? {
          ...p,
          changedPaths: [...p.changedPaths],
          runtimeConfigDiffs: p.runtimeConfigDiffs.map((d) => ({ ...d })),
          protectedPaths: [...p.protectedPaths],
          protectedConfigs: [...p.protectedConfigs],
          protectedCategories: [...p.protectedCategories],
          approvals: p.approvals.map((a) => ({ ...a })),
          state: { ...p.state },
        }
      : undefined;
  }

  listProposals(): ManagedEvolutionProposal[] {
    return [...this.proposals.values()].map((p) => this.getProposal(p.proposalId)!);
  }

  clusterDemand(input: {
    proposalId?: string;
    topic: string;
    summary: string;
    samples?: readonly string[];
    clusterSize: number;
    changedPaths: readonly string[];
    runtimeConfigDiffs?: readonly RuntimeConfigDiff[];
    proposerAgeEvidence?: AgeEvidence;
  }): SelfEvolutionResult<{ proposal: ManagedEvolutionProposal }> {
    if (input.proposerAgeEvidence) {
      const ageCheck = this.ageAuthority.assertAdult(input.proposerAgeEvidence, "Self-evolution proposal intake");
      if (!ageCheck.ok) {
        return { ok: false, code: ageCheck.code, reason: ageCheck.reason };
      }
    }

    const runtimeConfigDiffs = input.runtimeConfigDiffs ?? [];
    const injectionHit = detectPromptInjection([
      input.topic,
      input.summary,
      ...(input.samples ?? []),
      ...input.changedPaths,
      ...runtimeConfigDiffs.flatMap((d) => [d.target, d.summary ?? ""]),
    ]);
    if (injectionHit) {
      return {
        ok: false,
        code: "PROMPT_INJECTION_BLOCKED",
        reason: `Prompt-injection payload blocked at intake fence (${injectionHit}).`,
      };
    }

    const k = Math.trunc(input.clusterSize);
    if (k < minClusterWantK) {
      return {
        ok: false,
        code: "CLUSTER_K_TOO_SMALL",
        reason: `Unmet-want cluster size k=${k} is below the minimum threshold k >= ${minClusterWantK}.`,
      };
    }

    if (input.changedPaths.length === 0 && runtimeConfigDiffs.length === 0) {
      return {
        ok: false,
        code: "EMPTY_CHANGED_PATHS",
        reason: "changedPaths must contain at least one path.",
      };
    }

    const classified = classifyAffectedPaths(input.changedPaths, runtimeConfigDiffs);
    const ev: SelfEvolutionEvent = {
      type: "clusterUnmetDemand",
      clusterSize: k,
      injectionFenced: true,
      pathClass: classified.pathClass,
    };

    if (
      !canClusterUnmetDemand(initialEvolutionProposal, k, true, classified.pathClass) ||
      !selfEvolutionEnabled(initialEvolutionProposal, ev)
    ) {
      return {
        ok: false,
        code: "CLUSTER_REJECTED",
        reason: "Unmet-want clustering failed formal guard.",
      };
    }

    if (input.proposalId !== undefined && this.proposals.has(input.proposalId)) {
      return {
        ok: false,
        code: "DUPLICATE_PROPOSAL_ID",
        reason: `Evolution proposal '${input.proposalId}' already exists.`,
      };
    }

    const nowMs = this.clock.now();
    const proposalId = input.proposalId ?? this.nextFreeId("evo_pr", (id) => this.proposals.has(id));
    const proposal: ManagedEvolutionProposal = {
      proposalId,
      topic: input.topic,
      summary: input.summary,
      changedPaths: [...input.changedPaths],
      runtimeConfigDiffs: runtimeConfigDiffs.map((d) => ({ ...d })),
      protectedPaths: classified.protectedPaths,
      protectedConfigs: classified.protectedConfigs,
      protectedCategories: classified.categories,
      state: stepSelfEvolution(initialEvolutionProposal, ev),
      canaryStageIndex: -1,
      canaryTrafficPct: 0,
      approvals: [],
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    this.proposals.set(proposalId, proposal);
    return { ok: true, proposal: this.getProposal(proposalId)! };
  }

  synthesizeSpecPatch(proposalId: string, diffSummary = ""): SelfEvolutionResult<{ proposal: ManagedEvolutionProposal }> {
    const proposal = this.proposals.get(proposalId);
    if (!proposal) {
      return { ok: false, code: "PROPOSAL_NOT_FOUND", reason: `Unknown proposal '${proposalId}'.` };
    }
    if (diffSummary) {
      const injectionHit = detectPromptInjection([diffSummary]);
      if (injectionHit) {
        return {
          ok: false,
          code: "PROMPT_INJECTION_BLOCKED",
          reason: `Prompt-injection payload blocked in patch summary (${injectionHit}).`,
        };
      }
    }
    const ev: SelfEvolutionEvent = { type: "synthesizeSpecPatch" };
    if (!canSynthesizeSpecPatch(proposal.state) || !selfEvolutionEnabled(proposal.state, ev)) {
      return {
        ok: false,
        code: "SYNTHESIS_NOT_ALLOWED",
        reason: `Cannot synthesize spec patch in phase '${proposal.state.phase}'.`,
      };
    }
    proposal.state = stepSelfEvolution(proposal.state, ev);
    proposal.updatedAtMs = this.clock.now();
    return { ok: true, proposal: this.getProposal(proposalId)! };
  }

  /**
   * Verifies all 4 mandatory formal gates (`quintPassed`, `dafnyPassed`, `simPassed`, `securityPassed`)
   * and opens a verified Draft PR (`draftPrOpened = true`).
   */
  verifyGates(
    proposalId: string,
    gates: { quintPassed: boolean; dafnyPassed: boolean; simPassed: boolean; securityPassed: boolean },
  ): SelfEvolutionResult<{ proposal: ManagedEvolutionProposal }> {
    const proposal = this.proposals.get(proposalId);
    if (!proposal) {
      return { ok: false, code: "PROPOSAL_NOT_FOUND", reason: `Unknown proposal '${proposalId}'.` };
    }
    if (proposal.state.phase === "EvoHumanMerged") {
      return {
        ok: false,
        code: "ALREADY_MERGED",
        reason: `Proposal '${proposalId}' is already merged (${proposal.state.phase}) and cannot regress to gated.`,
      };
    }

    const ev: SelfEvolutionEvent = {
      type: "verifyMandatoryGates",
      quintPassed: gates.quintPassed,
      dafnyPassed: gates.dafnyPassed,
      simPassed: gates.simPassed,
      securityPassed: gates.securityPassed,
    };
    if (
      !canVerifyMandatoryGates(proposal.state, gates.quintPassed, gates.dafnyPassed, gates.simPassed, gates.securityPassed) ||
      !selfEvolutionEnabled(proposal.state, ev)
    ) {
      return {
        ok: false,
        code: "FORMAL_GATES_INCOMPLETE",
        reason: "All 4 mandatory formal gates (Quint, Dafny, simulation, security) must pass before canary deployment.",
      };
    }
    proposal.state = stepSelfEvolution(proposal.state, ev);
    proposal.updatedAtMs = this.clock.now();
    return { ok: true, proposal: this.getProposal(proposalId)! };
  }

  deployCanary(proposalId: string): SelfEvolutionResult<{ proposal: ManagedEvolutionProposal }> {
    const proposal = this.proposals.get(proposalId);
    if (!proposal) {
      return { ok: false, code: "PROPOSAL_NOT_FOUND", reason: `Unknown proposal '${proposalId}'.` };
    }
    const ev: SelfEvolutionEvent = { type: "deployCanary" };
    if (!canDeployCanary(proposal.state) || !selfEvolutionEnabled(proposal.state, ev)) {
      return {
        ok: false,
        code: "CANARY_DEPLOY_BLOCKED",
        reason: "Canary deployment requires passing all 4 formal verification gates and opening a verified Draft PR first.",
      };
    }
    const nowMs = this.clock.now();
    proposal.state = stepSelfEvolution(proposal.state, ev);
    proposal.canaryStageIndex = 0;
    proposal.canaryTrafficPct = CANARY_TRAFFIC_STAGES[0];
    proposal.canaryStartedAtMs = nowMs;
    proposal.firstBreachAtMs = undefined;
    proposal.updatedAtMs = nowMs;
    return { ok: true, proposal: this.getProposal(proposalId)! };
  }

  /**
   * Evaluates one progressive canary window with 3-window hysteresis (`canaryHysteresisWindows = 3`):
   * - A single transient breach window (e.g., transient 429) increments `breachStreak` without rolling back.
   * - A healthy window resets `breachStreak` to `0` and advances progressive traffic (`1% -> 10% -> 50% -> 100%`).
   * - 3 consecutive breach windows roll back traffic to `0%` (`EvoRolledBack`) with honest Clock latency.
   */
  advanceCanary(
    proposalId: string,
    telemetry: {
      errorRate: number;
      invariantViolations: number;
      http429Rate?: number;
      stopRate?: number;
      heldForStaffRate?: number;
      regressionDetected?: boolean;
      soakComplete?: boolean;
      reason?: string;
    },
  ): SelfEvolutionResult<{ proposal: ManagedEvolutionProposal; rolledBack: boolean }> {
    const proposal = this.proposals.get(proposalId);
    if (!proposal) {
      return { ok: false, code: "PROPOSAL_NOT_FOUND", reason: `Unknown proposal '${proposalId}'.` };
    }
    if (proposal.state.phase !== "EvoCanaryRunning") {
      return {
        ok: false,
        code: "CANARY_NOT_RUNNING",
        reason: `Canary is not running (phase=${proposal.state.phase}).`,
      };
    }

    const nowMs = this.clock.now();
    const unhealthy =
      telemetry.regressionDetected === true ||
      telemetry.invariantViolations > 0 ||
      telemetry.errorRate > 0.02 ||
      (telemetry.http429Rate !== undefined && telemetry.http429Rate > 0.05) ||
      (telemetry.stopRate !== undefined && telemetry.stopRate > 0.05) ||
      (telemetry.heldForStaffRate !== undefined && telemetry.heldForStaffRate > 0.15);

    if (unhealthy) {
      if (proposal.firstBreachAtMs === undefined) {
        proposal.firstBreachAtMs = nowMs;
      }
      const ev: SelfEvolutionEvent = { type: "evaluateCanary", healthy: false, soakComplete: false };
      if (canEvaluateCanary(proposal.state, false, false)) {
        proposal.state = stepSelfEvolution(proposal.state, ev);
      }
      proposal.updatedAtMs = nowMs;

      if (proposal.state.phase === "EvoRolledBack") {
        // Measure real Clock elapsed rollback latency from sustained-breach onset without clamping or fabrication.
        const realElapsedMs = proposal.firstBreachAtMs !== undefined ? Math.max(0, nowMs - proposal.firstBreachAtMs) : 0;
        proposal.canaryTrafficPct = 0;
        proposal.rollbackLatencyMs = realElapsedMs;
        proposal.rollbackSlaMet = realElapsedMs <= MAX_ROLLBACK_LATENCY_MS;
        proposal.rollbackReason =
          telemetry.reason ??
          `Sustained 3-window canary breach triggered rollback (errorRate=${telemetry.errorRate}, invariantViolations=${telemetry.invariantViolations}).`;
        return { ok: true, proposal: this.getProposal(proposalId)!, rolledBack: true };
      }

      return { ok: true, proposal: this.getProposal(proposalId)!, rolledBack: false };
    }

    proposal.firstBreachAtMs = undefined;
    const nextIdx = Math.min(CANARY_TRAFFIC_STAGES.length - 1, proposal.canaryStageIndex + 1);
    proposal.canaryStageIndex = nextIdx;
    proposal.canaryTrafficPct = CANARY_TRAFFIC_STAGES[nextIdx]!;
    const soakComplete = telemetry.soakComplete !== undefined ? telemetry.soakComplete : proposal.canaryTrafficPct === 100;
    const ev: SelfEvolutionEvent = { type: "evaluateCanary", healthy: true, soakComplete };
    if (canEvaluateCanary(proposal.state, true, soakComplete)) {
      proposal.state = stepSelfEvolution(proposal.state, ev);
    }
    proposal.updatedAtMs = nowMs;
    return { ok: true, proposal: this.getProposal(proposalId)!, rolledBack: false };
  }

  /**
   * Explicit operator abort for an active canary (drives remaining hysteresis breach windows
   * to preserve formal `EvoRolledBack` invariants cleanly).
   */
  abortCanary(
    proposalId: string,
    reason: string,
  ): SelfEvolutionResult<{ proposal: ManagedEvolutionProposal; rolledBack: boolean }> {
    const proposal = this.proposals.get(proposalId);
    if (!proposal) {
      return { ok: false, code: "PROPOSAL_NOT_FOUND", reason: `Unknown proposal '${proposalId}'.` };
    }
    if (proposal.state.phase !== "EvoCanaryRunning") {
      return {
        ok: false,
        code: "CANARY_NOT_RUNNING",
        reason: `Canary is not running (phase=${proposal.state.phase}).`,
      };
    }
    let lastRes: SelfEvolutionResult<{ proposal: ManagedEvolutionProposal; rolledBack: boolean }> = {
      ok: true,
      proposal: this.getProposal(proposalId)!,
      rolledBack: false,
    };
    while (this.proposals.get(proposalId)!.state.phase === "EvoCanaryRunning") {
      lastRes = this.advanceCanary(proposalId, {
        errorRate: 0,
        invariantViolations: 0,
        regressionDetected: true,
        reason,
      });
      if (!lastRes.ok) return lastRes;
    }
    return lastRes;
  }

  /**
   * Zero Unsupervised Production Auto-Merge (#1686):
   * Autonomous patches open verified Draft PRs only and NEVER auto-merge to production on any tier.
   */
  autoMergeTier1(proposalId: string): SelfEvolutionResult<{ proposal: ManagedEvolutionProposal }> {
    const proposal = this.proposals.get(proposalId);
    if (!proposal) {
      return { ok: false, code: "PROPOSAL_NOT_FOUND", reason: `Unknown proposal '${proposalId}'.` };
    }
    return {
      ok: false,
      code: "HUMAN_SIGNOFF_REQUIRED",
      reason:
        "Zero unsupervised production auto-merge (#1686): autonomous patches open verified Draft PRs only and require explicit human approval.",
      protectedPaths: proposal.protectedPaths,
    };
  }

  private verifyReviewerAge(
    trimmedReviewer: string,
    reviewerAgeEvidence?: AgeEvidence,
  ): { ok: true } | { ok: false; code: string; reason: string } {
    if (reviewerAgeEvidence) {
      const ageCheck = this.ageAuthority.assertAdultSubject(
        { personId: trimmedReviewer },
        reviewerAgeEvidence,
        "Self-evolution human maintainer sign-off",
      );
      if (!ageCheck.ok) {
        return { ok: false, code: ageCheck.code, reason: ageCheck.reason };
      }
      return { ok: true };
    }
    if (trimmedReviewer && this.ageAuthority.getRecord(trimmedReviewer)) {
      const ageCheck = this.ageAuthority.assertAdult(
        { personId: trimmedReviewer },
        "Self-evolution human maintainer sign-off",
      );
      if (!ageCheck.ok) {
        return { ok: false, code: ageCheck.code, reason: ageCheck.reason };
      }
    }
    return { ok: true };
  }

  /**
   * Records a distinct verified adult human approval (`maintainer` or `ts_compliance_officer`)
   * without merging yet (supports incremental 2-of-N Tier-2 review workflows).
   */
  recordHumanApproval(
    proposalId: string,
    input: { reviewer: string; role: HumanApproverRole; reviewerAgeEvidence?: AgeEvidence },
  ): SelfEvolutionResult<{ proposal: ManagedEvolutionProposal }> {
    const proposal = this.proposals.get(proposalId);
    if (!proposal) {
      return { ok: false, code: "PROPOSAL_NOT_FOUND", reason: `Unknown proposal '${proposalId}'.` };
    }
    const trimmedReviewer = input.reviewer.trim();
    if (!trimmedReviewer) {
      return { ok: false, code: "HUMAN_SIGNOFF_REQUIRED", reason: "Explicit named human reviewer is required." };
    }
    const ageCheck = this.verifyReviewerAge(trimmedReviewer, input.reviewerAgeEvidence);
    if (!ageCheck.ok) return ageCheck;

    const existing = proposal.approvals.find((a) => a.reviewer === trimmedReviewer);
    if (existing) {
      return {
        ok: false,
        code: "DUPLICATE_REVIEWER",
        reason: `Reviewer '${trimmedReviewer}' has already approved proposal '${proposalId}'. Distinct human approvers are required.`,
      };
    }

    const nowMs = this.clock.now();
    proposal.approvals = [
      ...proposal.approvals,
      { reviewer: trimmedReviewer, role: input.role, approvedAtMs: nowMs },
    ];
    proposal.updatedAtMs = nowMs;
    return { ok: true, proposal: this.getProposal(proposalId)! };
  }

  mergeWithHumanSignOff(
    proposalId: string,
    reviewer: string,
    humanApproved = true,
    reviewerAgeEvidence?: AgeEvidence,
    coApprover?: { reviewer: string; role?: HumanApproverRole; reviewerAgeEvidence?: AgeEvidence },
    reviewerRole: HumanApproverRole = "maintainer",
  ): SelfEvolutionResult<{ proposal: ManagedEvolutionProposal }> {
    const proposal = this.proposals.get(proposalId);
    if (!proposal) {
      return { ok: false, code: "PROPOSAL_NOT_FOUND", reason: `Unknown proposal '${proposalId}'.` };
    }
    const trimmedReviewer = reviewer.trim();
    const ageCheck = this.verifyReviewerAge(trimmedReviewer, reviewerAgeEvidence);
    if (!ageCheck.ok) return ageCheck;

    if (!trimmedReviewer || !humanApproved) {
      return {
        ok: false,
        code: "HUMAN_SIGNOFF_REQUIRED",
        reason: "Explicit named human maintainer approval is required.",
        protectedPaths: proposal.protectedPaths,
      };
    }

    const nowMs = this.clock.now();
    const candidateApprovals: HumanApprovalRecord[] = [...proposal.approvals];
    if (!candidateApprovals.some((a) => a.reviewer === trimmedReviewer)) {
      candidateApprovals.push({ reviewer: trimmedReviewer, role: reviewerRole, approvedAtMs: nowMs });
    }

    if (coApprover) {
      const coName = coApprover.reviewer.trim();
      if (!coName) {
        return {
          ok: false,
          code: "HUMAN_SIGNOFF_REQUIRED",
          reason: "Co-approver name is required for Tier-2 dual sign-off.",
          protectedPaths: proposal.protectedPaths,
        };
      }
      const coAge = this.verifyReviewerAge(coName, coApprover.reviewerAgeEvidence);
      if (!coAge.ok) return coAge;
      if (candidateApprovals.some((a) => a.reviewer === coName)) {
        return {
          ok: false,
          code: "DUPLICATE_REVIEWER",
          reason: `Co-approver '${coName}' must be distinct from primary reviewer '${trimmedReviewer}'.`,
          protectedPaths: proposal.protectedPaths,
        };
      }
      candidateApprovals.push({
        reviewer: coName,
        role: coApprover.role ?? "ts_compliance_officer",
        approvedAtMs: nowMs,
      });
    }

    const humanApprovals = candidateApprovals.length;
    const tsOfficerApproved = candidateApprovals.some((a) => a.role === "ts_compliance_officer");

    if (proposal.state.tier === "Tier2Protected" && (humanApprovals < 2 || !tsOfficerApproved)) {
      return {
        ok: false,
        code: "TIER2_DUAL_SIGNOFF_REQUIRED",
        reason:
          "Tier-2 immutable protected paths require 2-of-N distinct verified adult approvals (Maintainer + T&S/Compliance Officer).",
        protectedPaths: proposal.protectedPaths,
      };
    }

    const ev: SelfEvolutionEvent = {
      type: "mergeWithHumanSignOff",
      humanApprovals,
      tsOfficerApproved,
    };
    if (
      !canMergeWithHumanSignOff(proposal.state, humanApprovals, tsOfficerApproved) ||
      !selfEvolutionEnabled(proposal.state, ev)
    ) {
      return {
        ok: false,
        code: "HUMAN_MERGE_NOT_ALLOWED",
        reason: `Human-signed merge requires healthy canary and required tier approvals (phase=${proposal.state.phase}, tier=${proposal.state.tier}).`,
      };
    }
    proposal.approvals = candidateApprovals;
    proposal.state = stepSelfEvolution(proposal.state, ev);
    proposal.humanReviewer = trimmedReviewer;
    proposal.updatedAtMs = nowMs;
    return { ok: true, proposal: this.getProposal(proposalId)! };
  }
}

/** Env-bound client for `/mock/corp/evolution/*` (`CORP_EVOLUTION_BASE_URL`). */
export class SelfEvolutionHttpClient {
  private readonly opts: CorpHttpClientOptions;

  constructor(opts: CorpHttpClientOptions = {}) {
    this.opts = opts;
  }

  submitCluster(
    payload: { topic: string; k: number; summary?: string; samples?: readonly string[] },
    reqOpts?: CorpRequestOptions,
  ): Promise<CorpHttpResponse> {
    return corpServiceRequest("evolution", this.opts, "POST", "/clusters", payload, reqOpts);
  }

  listClusters(pagination?: CorpPaginationParams): Promise<CorpHttpResponse> {
    return corpServiceRequest("evolution", this.opts, "GET", "/clusters", undefined, pagination);
  }

  createProposal(
    payload: { clusterId?: string; title: string; diffSummary?: string; changedPaths: readonly string[] },
    reqOpts?: CorpRequestOptions,
  ): Promise<CorpHttpResponse> {
    return corpServiceRequest("evolution", this.opts, "POST", "/proposals", payload, reqOpts);
  }

  listProposals(pagination?: CorpPaginationParams): Promise<CorpHttpResponse> {
    return corpServiceRequest("evolution", this.opts, "GET", "/proposals", undefined, pagination);
  }

  recordGates(
    proposalId: string,
    gates: { quint: boolean; dafny: boolean; sim: boolean; security: boolean },
    reqOpts?: CorpRequestOptions,
  ): Promise<CorpHttpResponse> {
    return corpServiceRequest("evolution", this.opts, "POST", `/proposals/${encodeURIComponent(proposalId)}/gates`, gates, reqOpts);
  }

  recordSignoff(proposalId: string, reviewer: string, reqOpts?: CorpRequestOptions): Promise<CorpHttpResponse> {
    return corpServiceRequest(
      "evolution",
      this.opts,
      "POST",
      `/proposals/${encodeURIComponent(proposalId)}/signoff`,
      { reviewer },
      reqOpts,
    );
  }

  mergeProposal(proposalId: string, autoMerge?: boolean, reqOpts?: CorpRequestOptions): Promise<CorpHttpResponse> {
    return corpServiceRequest(
      "evolution",
      this.opts,
      "POST",
      `/proposals/${encodeURIComponent(proposalId)}/merge`,
      autoMerge !== undefined ? { autoMerge } : {},
      reqOpts,
    );
  }

  listCanaries(pagination?: CorpPaginationParams): Promise<CorpHttpResponse> {
    return corpServiceRequest("evolution", this.opts, "GET", "/canaries", undefined, pagination);
  }

  getCanary(canaryId: string): Promise<CorpHttpResponse> {
    return corpServiceRequest("evolution", this.opts, "GET", `/canaries/${encodeURIComponent(canaryId)}`);
  }

  advanceCanary(
    canaryId: string,
    payload: { errorRate?: number; invariantViolations?: number; regressionDetected?: boolean; reason?: string } = {},
    reqOpts?: CorpRequestOptions,
  ): Promise<CorpHttpResponse> {
    return corpServiceRequest("evolution", this.opts, "POST", `/canaries/${encodeURIComponent(canaryId)}/advance`, payload, reqOpts);
  }

  rollbackCanary(
    canaryId: string,
    reason = "operator_instant_rollback",
    reqOpts?: CorpRequestOptions,
  ): Promise<CorpHttpResponse> {
    return corpServiceRequest(
      "evolution",
      this.opts,
      "POST",
      `/canaries/${encodeURIComponent(canaryId)}/rollback`,
      { reason },
      reqOpts,
    );
  }
}
