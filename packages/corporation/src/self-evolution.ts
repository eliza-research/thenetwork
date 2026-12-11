import { posix } from "node:path";
import { MINUTE, RealClock, type Clock } from "../../core/src/clock.ts";
import {
  canAutoMergeTier1,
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
  evolutionTierForPath,
  GithubHttpClient,
  minClusterWantK,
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

const PROTECTED_PRIORITY: Record<AffectedPathClass, number> = {
  RoutineFeature: 0,
  PromptOrWeights: 1,
  CiOrLockfile: 2,
  SelfEvolutionSpec: 3,
  BillingOrTreasury: 4,
  ConsentOrLeak: 5,
  AgePolicy: 6,
};

function normalizeRepoPath(rawPath: string): { canonical: string; invalid: boolean } {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0")) {
    return { canonical: trimmed, invalid: true };
  }
  const slashed = trimmed.replace(/\\/g, "/");
  if (/^[a-zA-Z]:/.test(slashed)) {
    return { canonical: slashed, invalid: true };
  }
  const noLead = slashed.replace(/^\/+/, "");
  if (!noLead) {
    return { canonical: slashed, invalid: true };
  }
  const canonical = posix.normalize(noLead).replace(/\/+$/, "");
  if (!canonical || canonical === "." || canonical === ".." || canonical.startsWith("../")) {
    return { canonical, invalid: true };
  }
  return { canonical, invalid: false };
}

function classifySinglePath(rawPath: string): AffectedPathClass {
  const { canonical, invalid } = normalizeRepoPath(rawPath);
  if (invalid) {
    return "SelfEvolutionSpec";
  }
  const lower = canonical.toLowerCase();

  // 1. AgePolicy
  if (
    lower === "packages/core/src/policy.ts" ||
    lower.endsWith("/policy.ts") ||
    lower === "agents.md" ||
    lower === "claude.md" ||
    /(?:^|\/)[^/]*(?:memberage|friendintroage|age-authority|teen|minor|age)[^/]*\.(?:ts|tsx|md|dfy|sql|json)$/i.test(lower)
  ) {
    return "AgePolicy";
  }

  // 2. ConsentOrLeak
  if (
    lower === "packages/core/src/guard.ts" ||
    lower === "packages/mcp/src/leaks.ts" ||
    /(?:^|\/)[^/]*(?:consent|automatedreview|leak|guard|keyring)[^/]*\.(?:ts|tsx|md|dfy|sql)$/i.test(lower)
  ) {
    return "ConsentOrLeak";
  }

  // 3. BillingOrTreasury
  if (
    /(?:^|\/)[^/]*(?:billing|treasury|stripe|payout|corptreasury|sponsorship|corpsponsorship)[^/]*\.(?:ts|tsx|md|dfy|sql)$/i.test(
      lower,
    )
  ) {
    return "BillingOrTreasury";
  }

  // 4. SelfEvolutionSpec (including the self-evolution engine, twin, and any corp*.md / generated corp*.ts spec)
  if (
    lower.includes("corpselfevolution") ||
    lower.includes("self-evolution") ||
    lower.includes("corp-evolution") ||
    /^spec\/corp[^/]*\.md$/i.test(lower) ||
    /^packages\/core\/src\/generated\/corp[^/]*\.ts$/i.test(lower)
  ) {
    return "SelfEvolutionSpec";
  }

  // 5. CiOrLockfile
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
    lower.endsWith(".lock") ||
    lower.endsWith("lock.json")
  ) {
    return "CiOrLockfile";
  }

  // 6. PromptOrWeights
  if (
    lower.startsWith("prompts/") ||
    lower.includes("/prompts/") ||
    lower.startsWith("weights/") ||
    lower.includes("/weights/") ||
    lower.includes("review-judge") ||
    lower.includes("model-flywheel") ||
    lower.includes("corpmodelflywheel") ||
    /\.(?:safetensors|gguf|onnx|pt|ckpt|bin)$/i.test(lower)
  ) {
    return "PromptOrWeights";
  }

  return "RoutineFeature";
}

/**
 * Classifies ALL 6 immutable protected categories (`AgePolicy`, `ConsentOrLeak`,
 * `BillingOrTreasury`, `SelfEvolutionSpec`, `CiOrLockfile`, `PromptOrWeights`) as
 * `Tier2Protected` so none can ever auto-merge.
 */
export function classifyAffectedPaths(changedPaths: readonly string[]): {
  pathClass: AffectedPathClass;
  tier: EvolutionTier;
  protectedPaths: string[];
  categories: AffectedPathClass[];
} {
  const protectedPaths: string[] = [];
  const categorySet = new Set<AffectedPathClass>();
  let pathClass: AffectedPathClass = "RoutineFeature";

  for (const raw of changedPaths) {
    const { canonical, invalid } = normalizeRepoPath(raw);
    const cls = invalid ? "SelfEvolutionSpec" : classifySinglePath(canonical);
    if (cls !== "RoutineFeature") {
      protectedPaths.push(canonical || raw);
      categorySet.add(cls);
      if (PROTECTED_PRIORITY[cls] > PROTECTED_PRIORITY[pathClass]) {
        pathClass = cls;
      }
    }
  }

  return {
    pathClass,
    tier: evolutionTierForPath(pathClass),
    protectedPaths,
    categories: [...categorySet],
  };
}

export interface ManagedEvolutionProposal {
  proposalId: string;
  topic: string;
  summary: string;
  changedPaths: readonly string[];
  protectedPaths: readonly string[];
  protectedCategories: readonly AffectedPathClass[];
  state: EvolutionProposal;
  canaryStageIndex: number;
  canaryTrafficPct: number;
  canaryStartedAtMs?: number;
  /** Honest Clock-measured elapsed rollback latency in ms (never clamped or faked). */
  rollbackLatencyMs?: number;
  rollbackSlaMet?: boolean;
  rollbackReason?: string;
  humanReviewer?: string;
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

  /**
   * Generated ids share a namespace with caller-supplied ids, so a generated candidate can land on
   * a key a caller already took (for example an explicit `PREFIX_1`). Advance until the key is free
   * so a generated id never replaces a stored record.
   */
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
          protectedPaths: [...p.protectedPaths],
          protectedCategories: [...p.protectedCategories],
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
    proposerAgeEvidence?: AgeEvidence;
  }): SelfEvolutionResult<{ proposal: ManagedEvolutionProposal }> {
    if (input.proposerAgeEvidence) {
      const ageCheck = this.ageAuthority.assertAdult(input.proposerAgeEvidence, "Self-evolution proposal intake");
      if (!ageCheck.ok) {
        return { ok: false, code: ageCheck.code, reason: ageCheck.reason };
      }
    }

    const injectionHit = detectPromptInjection([
      input.topic,
      input.summary,
      ...(input.samples ?? []),
      ...input.changedPaths,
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

    if (input.changedPaths.length === 0) {
      return {
        ok: false,
        code: "EMPTY_CHANGED_PATHS",
        reason: "changedPaths must contain at least one path.",
      };
    }

    const classified = classifyAffectedPaths(input.changedPaths);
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

    // Re-clustering an existing proposal id would replace its protected-path classification, gate
    // results and human sign-off state with a fresh proposal under the same audit identity.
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
      protectedPaths: classified.protectedPaths,
      protectedCategories: classified.categories,
      state: stepSelfEvolution(initialEvolutionProposal, ev),
      canaryStageIndex: -1,
      canaryTrafficPct: 0,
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
   * Verifies all 4 mandatory formal gates (`quintPassed`, `dafnyPassed`, `simPassed`, `securityPassed`).
   */
  verifyGates(
    proposalId: string,
    gates: { quintPassed: boolean; dafnyPassed: boolean; simPassed: boolean; securityPassed: boolean },
  ): SelfEvolutionResult<{ proposal: ManagedEvolutionProposal }> {
    const proposal = this.proposals.get(proposalId);
    if (!proposal) {
      return { ok: false, code: "PROPOSAL_NOT_FOUND", reason: `Unknown proposal '${proposalId}'.` };
    }
    if (proposal.state.phase === "EvoAutoMerged" || proposal.state.phase === "EvoHumanMerged") {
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
        reason: "Canary deployment requires passing all 4 formal verification gates first.",
      };
    }
    const nowMs = this.clock.now();
    proposal.state = stepSelfEvolution(proposal.state, ev);
    proposal.canaryStageIndex = 0;
    proposal.canaryTrafficPct = CANARY_TRAFFIC_STAGES[0];
    proposal.canaryStartedAtMs = nowMs;
    proposal.updatedAtMs = nowMs;
    return { ok: true, proposal: this.getProposal(proposalId)! };
  }

  advanceCanary(
    proposalId: string,
    telemetry: { errorRate: number; invariantViolations: number; regressionDetected?: boolean; reason?: string },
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
      telemetry.errorRate > 0.02;

    if (unhealthy) {
      const ev: SelfEvolutionEvent = { type: "evaluateCanary", healthy: false };
      if (canEvaluateCanary(proposal.state, false)) {
        proposal.state = stepSelfEvolution(proposal.state, ev);
      }
      // Measure real Clock elapsed rollback latency without clamping or fabrication.
      const realElapsedMs = proposal.canaryStartedAtMs !== undefined ? Math.max(0, nowMs - proposal.canaryStartedAtMs) : 0;
      proposal.canaryTrafficPct = 0;
      proposal.rollbackLatencyMs = realElapsedMs;
      proposal.rollbackSlaMet = realElapsedMs <= MAX_ROLLBACK_LATENCY_MS;
      proposal.rollbackReason =
        telemetry.reason ??
        `Canary regression detected (errorRate=${telemetry.errorRate}, invariantViolations=${telemetry.invariantViolations}).`;
      proposal.updatedAtMs = nowMs;
      return { ok: true, proposal: this.getProposal(proposalId)!, rolledBack: true };
    }

    const nextIdx = Math.min(CANARY_TRAFFIC_STAGES.length - 1, proposal.canaryStageIndex + 1);
    proposal.canaryStageIndex = nextIdx;
    proposal.canaryTrafficPct = CANARY_TRAFFIC_STAGES[nextIdx]!;
    if (proposal.canaryTrafficPct === 100 && canEvaluateCanary(proposal.state, true)) {
      proposal.state = stepSelfEvolution(proposal.state, { type: "evaluateCanary", healthy: true });
    }
    proposal.updatedAtMs = nowMs;
    return { ok: true, proposal: this.getProposal(proposalId)!, rolledBack: false };
  }

  autoMergeTier1(proposalId: string): SelfEvolutionResult<{ proposal: ManagedEvolutionProposal }> {
    const proposal = this.proposals.get(proposalId);
    if (!proposal) {
      return { ok: false, code: "PROPOSAL_NOT_FOUND", reason: `Unknown proposal '${proposalId}'.` };
    }
    if (proposal.state.tier === "Tier2Protected" || proposal.protectedPaths.length > 0) {
      return {
        ok: false,
        code: "HUMAN_SIGNOFF_REQUIRED",
        reason: `Tier-2 protected paths cannot be auto-merged: ${proposal.protectedPaths.join(", ")}.`,
        protectedPaths: proposal.protectedPaths,
      };
    }
    const ev: SelfEvolutionEvent = { type: "autoMergeTier1" };
    if (!canAutoMergeTier1(proposal.state) || !selfEvolutionEnabled(proposal.state, ev)) {
      return {
        ok: false,
        code: "AUTO_MERGE_NOT_ALLOWED",
        reason: `Tier-1 auto-merge requires healthy 100% canary (phase=${proposal.state.phase}).`,
      };
    }
    proposal.state = stepSelfEvolution(proposal.state, ev);
    proposal.updatedAtMs = this.clock.now();
    return { ok: true, proposal: this.getProposal(proposalId)! };
  }

  mergeWithHumanSignOff(
    proposalId: string,
    reviewer: string,
    humanApproved = true,
    reviewerAgeEvidence?: AgeEvidence,
  ): SelfEvolutionResult<{ proposal: ManagedEvolutionProposal }> {
    const proposal = this.proposals.get(proposalId);
    if (!proposal) {
      return { ok: false, code: "PROPOSAL_NOT_FOUND", reason: `Unknown proposal '${proposalId}'.` };
    }
    const trimmedReviewer = reviewer.trim();
    if (reviewerAgeEvidence) {
      const ageCheck = this.ageAuthority.assertAdultSubject(
        { personId: trimmedReviewer },
        reviewerAgeEvidence,
        "Self-evolution human maintainer sign-off",
      );
      if (!ageCheck.ok) {
        return { ok: false, code: ageCheck.code, reason: ageCheck.reason };
      }
    } else if (trimmedReviewer && this.ageAuthority.getRecord(trimmedReviewer)) {
      const ageCheck = this.ageAuthority.assertAdult(
        { personId: trimmedReviewer },
        "Self-evolution human maintainer sign-off",
      );
      if (!ageCheck.ok) {
        return { ok: false, code: ageCheck.code, reason: ageCheck.reason };
      }
    }
    if (!trimmedReviewer || !humanApproved) {
      return {
        ok: false,
        code: "HUMAN_SIGNOFF_REQUIRED",
        reason: "Explicit named human maintainer approval is required.",
        protectedPaths: proposal.protectedPaths,
      };
    }
    const ev: SelfEvolutionEvent = { type: "mergeWithHumanSignOff", humanApproved: true };
    if (!canMergeWithHumanSignOff(proposal.state, true) || !selfEvolutionEnabled(proposal.state, ev)) {
      return {
        ok: false,
        code: "HUMAN_MERGE_NOT_ALLOWED",
        reason: `Human-signed merge requires healthy canary (phase=${proposal.state.phase}).`,
      };
    }
    proposal.state = stepSelfEvolution(proposal.state, ev);
    proposal.humanReviewer = reviewer.trim();
    proposal.updatedAtMs = this.clock.now();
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
