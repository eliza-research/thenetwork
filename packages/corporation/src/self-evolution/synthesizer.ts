import { createHash } from "node:crypto";
import { RealClock, type Clock } from "../../../core/src/clock.ts";
import type { AgeEvidence } from "../age-authority.ts";
import {
  scrubSandboxEnv,
  type AuthorPatchDraft,
  type SignedDraftPrArtifact,
  type VerifierGateReport,
} from "../ci-spine/index.ts";
import {
  classifyChangeTier,
  detectPromptInjection,
  maxHalfYearCapabilities,
  minAlternativeDesigns,
  SelfEvolutionEngine,
  type ManagedEvolutionProposal,
} from "../self-evolution.ts";
import type { QuarterlyProposalMemo } from "./demand-miner.ts";

/**
 * Human-Gated Spec & Prototype Synthesizer (#1694).
 *
 * - Mechanically blocks any proposal from advancing past `EvoProposedMemo` (`PROPOSED_MEMO`)
 *   without explicit CEO/CTO + Compliance Officer `spec/lock.json` approval (`humanScopeApproved == true`),
 *   complete `make-it-secure` Phase A threat model, >= 2 alternative designs, and <= 2 adjacent
 *   capabilities per half-year.
 * - Routes approved synthesis through the Zero-Trust CI Spine (#1686) with distinct Author &
 *   Independent Verifier sandboxes, opening a signed Draft PR only (never auto-merging).
 */

export interface HumanScopeLockApproval {
  readonly humanScopeApproved: boolean;
  readonly ceoCtoApprover: string;
  readonly ceoCtoAgeEvidence?: AgeEvidence;
  readonly complianceApprover: string;
  readonly complianceAgeEvidence?: AgeEvidence;
  readonly lockJsonDigest: string;
  readonly halfYearKey: string; // e.g., "2026-H2"
}

export interface SynthesizedStagingBundle {
  readonly proposalId: string;
  readonly candidateSpecPath: string;
  readonly prototypePreviewId: string;
  readonly draftPr: SignedDraftPrArtifact;
  readonly proposal: ManagedEvolutionProposal;
  readonly synthesizedAtMs: number;
}

export type SynthesizerResult =
  | { ok: true; bundle: SynthesizedStagingBundle }
  | { ok: false; code: string; reason: string; proposal?: ManagedEvolutionProposal };

/** Canonical "YYYY-Hn" for spellings like "2026-h2", "2026/H2" or " 2026h2 "; null when malformed. */
function canonicalHalfYearKey(raw: string): string | null {
  const m = /^(\d{4})[-\s/_]?h([12])$/i.exec(raw.trim());
  return m ? `${m[1]}-H${m[2]}` : null;
}

export class HumanGatedSynthesizer {
  private readonly clock: Clock;
  private readonly engine: SelfEvolutionEngine;
  private readonly hostEnv: Readonly<Record<string, string | undefined>>;
  private readonly halfYearCounts = new Map<string, number>();
  // Exact charge recorded per proposal at approval time, so a retry resumes
  // that charge instead of guessing key spellings. In-memory only: after a
  // synthesizer restart a recorded engine approval cannot be resumed here
  // (fail closed below) rather than risking a second approval or charge.
  private readonly chargedProposals = new Map<
    string,
    { halfYearKey: string; lockJsonDigest: string; candidateSpecPath: string; released: boolean }
  >();

  constructor(opts: {
    clock?: Clock;
    engine: SelfEvolutionEngine;
    hostEnv?: Readonly<Record<string, string | undefined>>;
  }) {
    this.clock = opts.clock ?? new RealClock();
    this.engine = opts.engine;
    this.hostEnv = opts.hostEnv ?? process.env;
  }

  getHalfYearApprovedCount(halfYearKey: string): number {
    const canonical = canonicalHalfYearKey(halfYearKey);
    return canonical ? (this.halfYearCounts.get(canonical) ?? 0) : 0;
  }

  /**
   * Attempts to synthesize a candidate Quint spec, prototype preview, and sandboxed Draft PR
   * for a `QuarterlyProposalMemo`. Fails closed if `humanScopeApproved !== true` or any #1694
   * governance gate is unmet, keeping the proposal strictly in `EvoProposedMemo`.
   */
  synthesizeApprovedProposal(input: {
    memo: QuarterlyProposalMemo;
    scopeLock: HumanScopeLockApproval;
    candidateSpecPath: string;
    prototypePreviewId: string;
    author: Omit<AuthorPatchDraft, "proposalId" | "topic" | "summary" | "changedPaths">;
    verifier: VerifierGateReport;
  }): SynthesizerResult {
    const proposalId = input.memo.proposal.proposalId;
    const current = this.engine.getProposal(proposalId);
    if (!current) {
      return { ok: false, code: "PROPOSAL_NOT_FOUND", reason: `Unknown proposal '${proposalId}'.` };
    }

    if (!input.scopeLock.humanScopeApproved) {
      return {
        ok: false,
        code: "HUMAN_SCOPE_APPROVAL_REQUIRED",
        reason: "Unapproved proposal cannot advance past PROPOSED_MEMO (humanScopeApproved is false).",
        proposal: current,
      };
    }

    // A retry after a failed synthesis or verifier gate resumes the
    // already-approved proposal: scope approval already advanced its phase
    // past EvoProposedMemo and already consumed its half-year slot, so
    // neither may be charged again. The resume is bound to the exact charge
    // recorded for this proposal — same approvers, lock digest, candidate
    // spec path, and canonical half-year — so it cannot ride the recorded
    // approval to a different lock or free another proposal's slot. A resume
    // releases exactly that recorded slot once; the charge below restores
    // it, and the released flag keeps a validation failure from releasing
    // it twice.
    const recordedApproval = current.scopeApproval;
    const charged = this.chargedProposals.get(proposalId);
    const chargedHalfYearKey = canonicalHalfYearKey(input.scopeLock.halfYearKey);
    const lockJsonDigest = input.scopeLock.lockJsonDigest.trim() || "spec/lock.json";
    const resuming =
      charged !== undefined &&
      current.state.humanScopeApproved &&
      recordedApproval !== undefined &&
      recordedApproval.ceoCtoApprover === input.scopeLock.ceoCtoApprover.trim() &&
      recordedApproval.complianceApprover === input.scopeLock.complianceApprover.trim() &&
      recordedApproval.lockJsonDigest === lockJsonDigest &&
      charged.lockJsonDigest === lockJsonDigest &&
      charged.candidateSpecPath === input.candidateSpecPath &&
      charged.halfYearKey === chargedHalfYearKey;
    if (current.state.humanScopeApproved && !resuming) {
      return {
        ok: false,
        code: "HUMAN_SCOPE_APPROVAL_REQUIRED",
        reason: "Proposal scope is already approved under a recorded approval this synthesizer cannot resume; synthesis must continue under that approval.",
        proposal: current,
      };
    }
    if (resuming && charged && !charged.released) {
      charged.released = true;
      const count = this.halfYearCounts.get(charged.halfYearKey);
      if (count !== undefined && count > 0) this.halfYearCounts.set(charged.halfYearKey, count - 1);
    }
    if (!resuming) {
      // Record the exact charge this attempt will make, before approval and
      // synthesis, so a synthesis failure (not only a gate failure) leaves
      // a resumable approval behind. An unapproved attempt's record is
      // overwritten by the next attempt and never resumes anything.
      this.chargedProposals.set(proposalId, {
        halfYearKey: chargedHalfYearKey ?? input.scopeLock.halfYearKey.trim(),
        lockJsonDigest,
        candidateSpecPath: input.candidateSpecPath,
        released: false,
      });
    }

    if (!input.memo.threatModel.phaseAComplete) {
      return {
        ok: false,
        code: "THREAT_MODEL_REQUIRED",
        reason: "make-it-secure Phase A threat model must be complete before synthesis.",
        proposal: current,
      };
    }

    if (input.memo.alternativeDesigns.length < minAlternativeDesigns) {
      return {
        ok: false,
        code: "INSUFFICIENT_ALTERNATIVES",
        reason: `At least ${minAlternativeDesigns} alternative designs are required before synthesis.`,
        proposal: current,
      };
    }

    const halfYearKey = canonicalHalfYearKey(input.scopeLock.halfYearKey);
    if (!halfYearKey) {
      return {
        ok: false,
        code: "HALF_YEAR_KEY_INVALID",
        reason: `halfYearKey '${input.scopeLock.halfYearKey}' must look like "2026-H2".`,
        proposal: current,
      };
    }
    const priorCount = this.getHalfYearApprovedCount(halfYearKey);
    if (priorCount >= maxHalfYearCapabilities) {
      return {
        ok: false,
        code: "HALF_YEAR_CAP_EXCEEDED",
        reason: `Half-year adjacent capability cap (${maxHalfYearCapabilities}) already reached for ${halfYearKey}.`,
        proposal: current,
      };
    }

    const authorId = input.author.authorAgentId.trim();
    const verifierId = input.verifier.verifierAgentId.trim();
    if (!authorId || !verifierId) {
      return {
        ok: false,
        code: "AGENT_IDENTITY_REQUIRED",
        reason: "Both authorAgentId and verifierAgentId are required.",
        proposal: current,
      };
    }
    if (authorId === verifierId) {
      return {
        ok: false,
        code: "SAME_AGENT_ROLE_VIOLATION",
        reason: "Author Agent and Independent Verifier Agent must be separate identities.",
        proposal: current,
      };
    }
    if (
      !input.verifier.independentTestPath.trim() ||
      input.verifier.independentTestPath.trim() === input.author.reproTestPath.trim()
    ) {
      return {
        ok: false,
        code: "INDEPENDENT_VERIFIER_TEST_REQUIRED",
        reason: "Independent Verifier Agent must provide a test path distinct from the Author repro test.",
        proposal: current,
      };
    }
    if (input.verifier.independentAssertionsCount < 1 || !input.verifier.adversarialChecksPassed) {
      return {
        ok: false,
        code: "VERIFIER_ASSERTIONS_INCOMPLETE",
        reason: "Independent Verifier Agent must pass independent adversarial assertions.",
        proposal: current,
      };
    }

    const injHit = detectPromptInjection([
      input.candidateSpecPath,
      input.prototypePreviewId,
      input.author.diffSummary,
    ]);
    if (injHit) {
      return {
        ok: false,
        code: "PROMPT_INJECTION_BLOCKED",
        reason: `Prompt-injection blocked in synthesis inputs (${injHit}).`,
        proposal: current,
      };
    }

    // 1. Record formal human scope approval on SelfEvolutionEngine (EvoProposedMemo -> EvoScopeApproved),
    // unless this call resumes an approval recorded by an earlier attempt.
    const scopeRes = resuming
      ? { ok: true as const, proposal: current }
      : this.engine.approveHumanScope(proposalId, {
      threatModelComplete: input.memo.threatModel.phaseAComplete,
      threatModelSummary: `Regulatory risks: ${input.memo.regulatoryFootprint.highRiskReasons.join("; ") || "low"}`,
      alternativeDesigns: input.memo.alternativeDesigns.map((a) => a.name),
      ceoCtoApprover: input.scopeLock.ceoCtoApprover,
      ceoCtoApproved: true,
      ceoCtoAgeEvidence: input.scopeLock.ceoCtoAgeEvidence,
      complianceApprover: input.scopeLock.complianceApprover,
      complianceApproved: true,
      complianceAgeEvidence: input.scopeLock.complianceAgeEvidence,
      lockJsonDigest: input.scopeLock.lockJsonDigest,
      priorHalfYearCount: priorCount,
    });
    if (!scopeRes.ok) {
      return { ok: false, code: scopeRes.code, reason: scopeRes.reason, proposal: this.engine.getProposal(proposalId) };
    }
    this.halfYearCounts.set(halfYearKey, priorCount + 1);

    // 2. Synthesize spec patch (EvoScopeApproved -> EvoSpecSynthesized). A resumed
    // attempt whose patch already synthesized skips straight to the gates.
    const chargeRecord = this.chargedProposals.get(proposalId);
    if (chargeRecord) chargeRecord.released = false;
    const synRes =
      this.engine.getProposal(proposalId)?.state.phase === "EvoScopeApproved"
        ? this.engine.synthesizeSpecPatch(proposalId, input.author.diffSummary)
        : { ok: true as const, proposal: current };
    if (!synRes.ok) {
      return { ok: false, code: synRes.code, reason: synRes.reason, proposal: this.engine.getProposal(proposalId) };
    }

    // 3. Verify all 4 formal & CI gates in scrubbed zero-privilege sandboxes (EvoSpecSynthesized -> EvoGatesPassed + Draft PR).
    const authorSandbox = scrubSandboxEnv(this.hostEnv, "author");
    const verifierSandbox = scrubSandboxEnv(this.hostEnv, "verifier");
    const g = input.verifier.gates;
    const gateRes = this.engine.verifyGates(proposalId, {
      quintPassed: g.check && g.specCheckGenerated,
      dafnyPassed: g.check && g.typecheck,
      simPassed: g.sim && g.emulateAudit,
      securityPassed: g.security && g.testIntegration,
    });
    if (!gateRes.ok) {
      return { ok: false, code: gateRes.code, reason: gateRes.reason, proposal: this.engine.getProposal(proposalId) };
    }

    const tierInfo = classifyChangeTier({
      changedPaths: input.memo.changedPaths,
      runtimeConfigDiffs: input.author.runtimeConfigDiffs ?? [],
    });
    const nowMs = this.clock.now();
    const artifactSignatureSha256 = createHash("sha256")
      .update(
        JSON.stringify({
          proposalId,
          candidateSpecPath: input.candidateSpecPath,
          prototypePreviewId: input.prototypePreviewId,
          lockJsonDigest: input.scopeLock.lockJsonDigest,
          authorAgentId: authorId,
          verifierAgentId: verifierId,
          authorSandboxDigest: authorSandbox.envDigestSha256,
          verifierSandboxDigest: verifierSandbox.envDigestSha256,
          nowMs,
        }),
      )
      .digest("hex");

    const draftPr: SignedDraftPrArtifact = {
      proposalId,
      isDraft: true,
      autoMergeRequested: false,
      tier: tierInfo.tier,
      pathClass: tierInfo.pathClass,
      requiredApprovals: tierInfo.requiredApprovals,
      requiredCanarySoakHours: tierInfo.requiredCanarySoakHours,
      protectedPaths: tierInfo.protectedPaths,
      protectedConfigs: tierInfo.protectedConfigs,
      authorAgentId: authorId,
      verifierAgentId: verifierId,
      authorSandboxDigest: authorSandbox.envDigestSha256,
      verifierSandboxDigest: verifierSandbox.envDigestSha256,
      fencedIncidentPayload: `<untrusted_input label="${proposalId}">\n${input.memo.topic}\n</untrusted_input>`,
      artifactSignatureSha256,
      proposal: gateRes.proposal,
      createdAtMs: nowMs,
    };

    return {
      ok: true,
      bundle: {
        proposalId,
        candidateSpecPath: input.candidateSpecPath,
        prototypePreviewId: input.prototypePreviewId,
        draftPr,
        proposal: gateRes.proposal,
        synthesizedAtMs: nowMs,
      },
    };
  }
}
