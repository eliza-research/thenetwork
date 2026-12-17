// spec/corpSelfEvolution.md, "Story: Synthesize and verify changes only from fenced, clustered demand"
// spec/corpSelfEvolution.md, "Story: Gate canary deployment on all 4 gates, enforce zero unsupervised auto-merge, and roll back on 3-window sustained breach"
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { HOUR, MINUTE, SimClock } from "../../core/src/clock.ts";
import {
  CanaryController,
  CANARY_ROLLBACK_SLA_MS,
  verifyBuildProvenance,
  type SlsaSigstoreProvenance,
} from "../../../deploy/canary-controller.ts";
import {
  evaluateCiTierGuard,
  extractRuntimeConfigDiffsFromPatch,
  verifyCodeownersCoverage,
} from "../../../scripts/ci-tier-guard.ts";
import {
  assertSandboxNetworkBlocked,
  classifyAffectedPaths,
  classifyChangeTier,
  normalizeRepoPath,
  scrubSandboxEnv,
  SelfEvolutionEngine,
  ZeroTrustCiSpineRunner,
} from "../src/index.ts";

const START_MS = Date.UTC(2026, 11, 1, 12, 0, 0);
const COMMIT_SHA = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
const DIGEST_SHA256 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const SIGSTORE_HASH = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

const VALID_PROVENANCE: SlsaSigstoreProvenance = {
  slsaLevel: 3,
  builderId: "https://github.com/actions/runner/github-hosted",
  commitSha: COMMIT_SHA,
  artifactDigestSha256: DIGEST_SHA256,
  sigstoreBundleHash: SIGSTORE_HASH,
  rekorLogIndex: 42_198_765,
};

describe("Issue #1686 — Zero-Trust Self-Healing CI Spine, Path Normalization, CODEOWNERS & <2m Hysteresis Canary", () => {
  it("normalizes path traversal tricks (.., backslashes, double percent-encoding, null bytes) and classifies runtime behavioral configs as Tier2Protected", () => {
    const traversalTargets = [
      "packages/core/src/../src/policy.ts",
      "apps\\observatory\\..\\..\\spec\\lock.json",
      "apps/foo/%2e%2e/%2e%2e/packages/core/src/guard.ts",
      "apps/foo/%252e%252e/%252e%252e/.github/workflows/ci.yml",
      "../../../etc/passwd",
      "packages/core/src/ics.ts\0.txt",
    ];
    for (const target of traversalTargets) {
      const cls = classifyAffectedPaths([target]);
      expect(cls.tier, `Expected traversal target '${target}' to fail closed as Tier2Protected`).toBe("Tier2Protected");
      expect(cls.autoMergeAllowed).toBe(false);
    }

    expect(normalizeRepoPath("apps\\observatory\\..\\..\\spec\\lock.json")).toEqual({
      normalized: "spec/lock.json",
      traversalEscape: false,
    });
    expect(normalizeRepoPath("../../../etc/passwd").traversalEscape).toBe(true);

    // Runtime behavioral configs: prompts, matching weights, bandit priors, sim thresholds, spec/lock.json
    const runtimeConfigPaths = [
      "prompts/review-judge.txt",
      "weights/clef-weights.json",
      "scripts/sim.ts",
      "spec/lock.json",
      ".github/CODEOWNERS",
    ];
    for (const p of runtimeConfigPaths) {
      const cls = classifyChangeTier({ changedPaths: [p] });
      expect(cls.tier, `Expected runtime config '${p}' to be Tier2Protected`).toBe("Tier2Protected");
      expect(cls.requiredApprovals).toBe(2);
      expect(cls.requiredCanarySoakHours).toBe(72);
    }

    // Tier 0 telemetry vs Tier 1 routine feature
    const tier0 = classifyChangeTier({ changedPaths: ["packages/core/src/telemetry.ts"] });
    expect(tier0.tier).toBe("Tier0DraftFix");
    expect(tier0.requiredApprovals).toBe(1);
    expect(tier0.requiredCanarySoakHours).toBe(24);
    expect(tier0.autoMergeAllowed).toBe(false);

    const tier1 = classifyChangeTier({ changedPaths: ["packages/core/src/ics.ts"] });
    expect(tier1.tier).toBe("Tier1Routine");
    expect(tier1.requiredApprovals).toBe(1);
    expect(tier1.requiredCanarySoakHours).toBe(48);
    expect(tier1.autoMergeAllowed).toBe(false);

    // Inline unified diff behavioral config detection inside a routine file
    const sampleDiff = [
      "+++ b/packages/engine/src/helper.ts",
      "-const MATCH_WEIGHTS = { fit: 0.7 };",
      "+const MATCH_WEIGHTS = { fit: 0.2 };",
    ].join("\n");
    const extracted = extractRuntimeConfigDiffsFromPatch(sampleDiff, ["packages/engine/src/helper.ts"]);
    expect(extracted).toHaveLength(1);
    expect(extracted[0]?.kind).toBe("matching_weight");

    const codeowners = readFileSync(resolve(process.cwd(), ".github/CODEOWNERS"), "utf8");
    expect(verifyCodeownersCoverage(codeowners).ok).toBe(true);

    // Autonomous non-draft PR touching matching weights blocked without 2-of-N + T&S signoff
    const blockedGuard = evaluateCiTierGuard({
      changedPaths: ["packages/engine/src/helper.ts"],
      diffText: sampleDiff,
      isAutonomousPr: true,
      isDraftPr: false,
      humanApprovals: 1,
      tsOfficerApproved: true,
      codeownersContent: codeowners,
    });
    expect(blockedGuard.ok).toBe(false);
    expect(blockedGuard.code).toBe("TIER2_DUAL_SIGNOFF_REQUIRED");

    // Draft PR allowed to open for human review
    const draftGuard = evaluateCiTierGuard({
      changedPaths: ["packages/engine/src/helper.ts"],
      diffText: sampleDiff,
      isAutonomousPr: true,
      isDraftPr: true,
      humanApprovals: 0,
      codeownersContent: codeowners,
    });
    expect(draftGuard.ok).toBe(true);
    expect(draftGuard.tier).toBe("Tier2Protected");
  });

  it("enforces Zero Unsupervised Production Auto-Merge across Tier 0/1/2 and 2-of-N Maintainer + T&S Officer for Tier 2", () => {
    const clock = new SimClock(START_MS);
    const engine = new SelfEvolutionEngine({ clock });

    // Tier 0 Telemetry fix: autoMergeTier1 blocked; 1-of-N human approval merges cleanly
    const t0 = engine.clusterDemand({
      topic: "telemetry_format",
      summary: "Fix structured log timestamp field.",
      clusterSize: 26,
      changedPaths: ["packages/core/src/telemetry.ts"],
    });
    expect(t0.ok).toBe(true);
    if (!t0.ok) return;
    expect(t0.proposal.state.tier).toBe("Tier0DraftFix");
    expect(
      engine.approveHumanScope(t0.proposal.proposalId, {
        threatModelComplete: true,
        alternativeDesigns: ["log_timestamp_minimal", "log_timestamp_schema"],
        ceoCtoApprover: "ceo_cto_dana",
        complianceApprover: "compliance_elena",
        priorHalfYearCount: 0,
      }).ok,
    ).toBe(true);
    expect(engine.synthesizeSpecPatch(t0.proposal.proposalId, "log fix").ok).toBe(true);
    expect(engine.verifyGates(t0.proposal.proposalId, { quintPassed: true, dafnyPassed: true, simPassed: true, securityPassed: true }).ok).toBe(true);
    expect(engine.getProposal(t0.proposal.proposalId)?.state.draftPrOpened).toBe(true);
    expect(engine.deployCanary(t0.proposal.proposalId).ok).toBe(true);
    for (let i = 0; i < 3; i += 1) {
      expect(engine.advanceCanary(t0.proposal.proposalId, { errorRate: 0, invariantViolations: 0 }).ok).toBe(true);
    }
    expect(
      engine.recordBountiedAdultQa(t0.proposal.proposalId, {
        adultTestersVerified: true,
        testerIds: ["qa_adult_01"],
        stripeUsdFiatOnly: true,
        receiptsComplete: true,
        criticalDefects: 0,
      }).ok,
    ).toBe(true);
    expect(engine.autoMergeTier1(t0.proposal.proposalId)).toMatchObject({ ok: false, code: "HUMAN_SIGNOFF_REQUIRED" });
    const t0Merge = engine.mergeWithHumanSignOff(t0.proposal.proposalId, "eng_alice", true);
    expect(t0Merge.ok).toBe(true);
    if (t0Merge.ok) {
      expect(t0Merge.proposal.state.phase).toBe("EvoHumanMerged");
      expect(t0Merge.proposal.state.humanApprovals).toBe(1);
    }

    // Tier 2 protected path: 1 approval fails, 2 maintainers without T&S fails, duplicate reviewer fails, 2-of-N with T&S passes
    const t2 = engine.clusterDemand({
      topic: "age_policy_update",
      summary: "Tighten age validation helper.",
      clusterSize: 28,
      changedPaths: ["packages/core/src/policy.ts"],
    });
    expect(t2.ok).toBe(true);
    if (!t2.ok) return;
    expect(
      engine.approveHumanScope(t2.proposal.proposalId, {
        threatModelComplete: true,
        alternativeDesigns: ["age_guard_minimal", "age_guard_strict"],
        ceoCtoApprover: "ceo_cto_dana",
        complianceApprover: "compliance_elena",
        priorHalfYearCount: 1,
      }).ok,
    ).toBe(true);
    expect(engine.synthesizeSpecPatch(t2.proposal.proposalId, "age check").ok).toBe(true);
    expect(engine.verifyGates(t2.proposal.proposalId, { quintPassed: true, dafnyPassed: true, simPassed: true, securityPassed: true }).ok).toBe(true);
    expect(engine.deployCanary(t2.proposal.proposalId).ok).toBe(true);
    for (let i = 0; i < 3; i += 1) {
      expect(engine.advanceCanary(t2.proposal.proposalId, { errorRate: 0, invariantViolations: 0 }).ok).toBe(true);
    }
    expect(
      engine.recordBountiedAdultQa(t2.proposal.proposalId, {
        adultTestersVerified: true,
        testerIds: ["qa_adult_02"],
        stripeUsdFiatOnly: true,
        receiptsComplete: true,
        criticalDefects: 0,
      }).ok,
    ).toBe(true);
    expect(engine.mergeWithHumanSignOff(t2.proposal.proposalId, "eng_alice", true)).toMatchObject({
      ok: false,
      code: "TIER2_DUAL_SIGNOFF_REQUIRED",
    });
    expect(
      engine.mergeWithHumanSignOff(t2.proposal.proposalId, "eng_alice", true, undefined, {
        reviewer: "eng_bob",
        role: "maintainer",
      }),
    ).toMatchObject({ ok: false, code: "TIER2_DUAL_SIGNOFF_REQUIRED" });
    expect(
      engine.mergeWithHumanSignOff(t2.proposal.proposalId, "eng_alice", true, undefined, {
        reviewer: "eng_alice",
        role: "ts_compliance_officer",
      }),
    ).toMatchObject({ ok: false, code: "DUPLICATE_REVIEWER" });

    const t2Merged = engine.mergeWithHumanSignOff(t2.proposal.proposalId, "eng_alice", true, undefined, {
      reviewer: "ts_officer_maya",
      role: "ts_compliance_officer",
    });
    expect(t2Merged.ok).toBe(true);
    if (t2Merged.ok) {
      expect(t2Merged.proposal.state.phase).toBe("EvoHumanMerged");
      expect(t2Merged.proposal.state.humanApprovals).toBe(2);
      expect(t2Merged.proposal.state.tsOfficerApproved).toBe(true);
    }
    expect(engine.verifyInvariants()).toBe(true);
  });

  it("proves zero-privilege sandbox isolation (strips prod secrets & NTWRK_ALLOW_DEPLOY, blocks network, enforces Author vs Verifier separation)", () => {
    const hostEnv = {
      PATH: "/usr/bin:/bin",
      SURPLUS_API_KEY: "sk-surplus-live-secret",
      OPENAI_API_KEY: "sk-openai-live-secret",
      CLOUDFLARE_API_TOKEN: "cf-live-token",
      STRIPE_SECRET_KEY: "sk_live_stripe",
      NETWORK_DATABASE_URL: "postgres://prod:secret@db.internal/net",
      GITHUB_TOKEN: "ghp_live_token",
      NTWRK_ALLOW_DEPLOY: "1",
    };

    const authorEnv = scrubSandboxEnv(hostEnv, "author");
    expect(authorEnv.env.NTWRK_ALLOW_DEPLOY).toBe("");
    expect(authorEnv.env.SURPLUS_API_KEY).toBe("");
    expect(authorEnv.env.OPENAI_API_KEY).toBe("");
    expect(authorEnv.env.CLOUDFLARE_API_TOKEN).toBe("");
    expect(authorEnv.env.GITHUB_TOKEN).toBe("");
    expect(authorEnv.env.STRIPE_SECRET_KEY).toBeUndefined();
    expect(authorEnv.env.NETWORK_DATABASE_URL).toBeUndefined();
    expect(authorEnv.env.SANDBOX_NETWORK_DISABLED).toBe("1");
    expect(authorEnv.capabilities.allowOutboundNetwork).toBe(false);
    expect(authorEnv.capabilities.allowDeploy).toBe(false);
    expect(authorEnv.capabilities.allowProductionMerge).toBe(false);
    expect(assertSandboxNetworkBlocked("https://api.openai.com/v1/chat/completions")).toMatchObject({
      ok: false,
      code: "SANDBOX_NETWORK_BLOCKED",
    });

    const clock = new SimClock(START_MS);
    const runner = new ZeroTrustCiSpineRunner({ clock, hostEnv });

    // Same agent acting as both author and verifier MUST be rejected
    const sameAgent = runner.runIncidentToDraftPr({
      incidents: [{ spanId: "sp1", errorClass: "TypeError", scrubbedMessage: "Null ICS location", affectedRoute: "/ics", uniqueAdultCount: 28 }],
      author: {
        authorAgentId: "agent_alpha",
        topic: "ics_null_fix",
        summary: "Guard null location in ICS formatter",
        changedPaths: ["packages/core/src/ics.ts"],
        diffSummary: "Check location before trim",
        reproTestPath: "packages/core/test/ics-repro.test.ts",
      },
      verifier: {
        verifierAgentId: "agent_alpha",
        independentTestPath: "packages/core/test/ics-verifier.test.ts",
        independentAssertionsCount: 3,
        gates: { check: true, specCheckGenerated: true, typecheck: true, sim: true, security: true, testIntegration: true, emulateAudit: true },
        adversarialChecksPassed: true,
      },
    });
    expect(sameAgent).toMatchObject({ ok: false, code: "SAME_AGENT_ROLE_VIOLATION" });

    // A different spelling of the Author test path is not an independent Verifier test.
    for (const independentTestPath of [
      "./packages/core/test/ics-repro.test.ts",
      "packages//core/test/ics-repro.test.ts",
      "packages/core/test/../test/ics-repro.test.ts",
      "packages\\core\\test\\ics-repro.test.ts",
      "/packages/core/test/ics-repro.test.ts",
      "packages/core/test/%69cs-repro.test.ts",
    ]) {
      const sameTest = runner.runIncidentToDraftPr({
        incidents: [{ spanId: "sp1b", errorClass: "TypeError", scrubbedMessage: "Null ICS location", affectedRoute: "/ics", uniqueAdultCount: 28 }],
        author: {
          authorAgentId: "agent_author_1",
          topic: "ics_null_fix",
          summary: "Guard null location in ICS formatter",
          changedPaths: ["packages/core/src/ics.ts"],
          diffSummary: "Check location before trim",
          reproTestPath: "packages/core/test/ics-repro.test.ts",
        },
        verifier: {
          verifierAgentId: "agent_verifier_2",
          independentTestPath,
          independentAssertionsCount: 3,
          gates: { check: true, specCheckGenerated: true, typecheck: true, sim: true, security: true, testIntegration: true, emulateAudit: true },
          adversarialChecksPassed: true,
        },
      });
      expect(sameTest, independentTestPath).toMatchObject({ ok: false, code: "INDEPENDENT_VERIFIER_TEST_REQUIRED" });
    }

    const emptyAuthorTest = runner.runIncidentToDraftPr({
      incidents: [{ spanId: "sp1c", errorClass: "TypeError", scrubbedMessage: "Null ICS location", affectedRoute: "/ics", uniqueAdultCount: 28 }],
      author: {
        authorAgentId: "agent_author_1",
        topic: "ics_null_fix",
        summary: "Guard null location in ICS formatter",
        changedPaths: ["packages/core/src/ics.ts"],
        diffSummary: "Check location before trim",
        reproTestPath: "./",
      },
      verifier: {
        verifierAgentId: "agent_verifier_2",
        independentTestPath: "packages/core/test/ics-verifier.test.ts",
        independentAssertionsCount: 3,
        gates: { check: true, specCheckGenerated: true, typecheck: true, sim: true, security: true, testIntegration: true, emulateAudit: true },
        adversarialChecksPassed: true,
      },
    });
    expect(emptyAuthorTest).toMatchObject({ ok: false, code: "INDEPENDENT_VERIFIER_TEST_REQUIRED" });

    // Separate Author and Independent Verifier opens signed Draft PR only (never auto-merged)
    const okRun = runner.runIncidentToDraftPr({
      incidents: [{ spanId: "sp2", errorClass: "TypeError", scrubbedMessage: "Null ICS location", affectedRoute: "/ics", uniqueAdultCount: 28 }],
      author: {
        authorAgentId: "agent_author_1",
        topic: "ics_null_fix",
        summary: "Guard null location in ICS formatter",
        changedPaths: ["packages/core/src/ics.ts"],
        diffSummary: "Check location before trim",
        reproTestPath: "packages/core/test/ics-repro.test.ts",
      },
      verifier: {
        verifierAgentId: "agent_verifier_2",
        independentTestPath: "packages/core/test/ics-verifier.test.ts",
        independentAssertionsCount: 4,
        gates: { check: true, specCheckGenerated: true, typecheck: true, sim: true, security: true, testIntegration: true, emulateAudit: true },
        adversarialChecksPassed: true,
      },
    });
    expect(okRun.ok).toBe(true);
    if (okRun.ok) {
      expect(okRun.draftPr.isDraft).toBe(true);
      expect(okRun.draftPr.autoMergeRequested).toBe(false);
      expect(okRun.draftPr.tier).toBe("Tier1Routine");
      expect(okRun.draftPr.fencedIncidentPayload).toContain('<untrusted_input label="incident_sp2">');
      expect(okRun.draftPr.artifactSignatureSha256).toHaveLength(64);
    }
  });

  it("verifies SLSA/Sigstore provenance, prevents transient 429 canary flapping, rolls back 3 consecutive breaches in <120s, and enforces progressive soak", () => {
    expect(verifyBuildProvenance(undefined, COMMIT_SHA, DIGEST_SHA256).code).toBe("PROVENANCE_MISSING");
    expect(verifyBuildProvenance({ ...VALID_PROVENANCE, slsaLevel: 2 }, COMMIT_SHA, DIGEST_SHA256).code).toBe("SLSA_LEVEL_INSUFFICIENT");
    expect(verifyBuildProvenance({ ...VALID_PROVENANCE, builderId: "https://evil.example/builder" }, COMMIT_SHA, DIGEST_SHA256).code).toBe(
      "UNTRUSTED_SLSA_BUILDER",
    );
    expect(verifyBuildProvenance(VALID_PROVENANCE, COMMIT_SHA, DIGEST_SHA256).ok).toBe(true);

    const clock = new SimClock(START_MS);
    const controller = new CanaryController({ clock });

    // Tier-2 release blocked without 2-of-N + T&S Officer
    expect(
      controller.startRollout({
        releaseId: "rel_t2_blocked",
        tier: "Tier2Protected",
        commitSha: COMMIT_SHA,
        artifactDigestSha256: DIGEST_SHA256,
        provenance: VALID_PROVENANCE,
        humanApprovals: 1,
        tsOfficerApproved: true,
      }),
    ).toMatchObject({ ok: false, code: "HUMAN_SIGNOFF_REQUIRED" });

    // Start Tier-0 rollout (1% -> 10% -> 50% -> 100%, 24h soak)
    const startRes = controller.startRollout({
      releaseId: "rel_hysteresis",
      tier: "Tier0DraftFix",
      commitSha: COMMIT_SHA,
      artifactDigestSha256: DIGEST_SHA256,
      provenance: VALID_PROVENANCE,
      humanApprovals: 1,
      tsOfficerApproved: false,
    });
    expect(startRes.ok).toBe(true);
    if (!startRes.ok) return;
    expect(startRes.rollout.trafficPct).toBe(1);

    // (a) Single transient 429 window MUST NOT flap/rollback
    const w1 = controller.recordWindow("rel_hysteresis", {
      error5xxRate: 0.001,
      http429Rate: 0.32,
      p95LatencyMs: 220,
      leakGuardAnomalies: 0,
      stopRate: 0.01,
      heldForStaffRate: 0.04,
    });
    expect(w1.ok).toBe(true);
    if (w1.ok) {
      expect(w1.rolledBack).toBe(false);
      expect(w1.rollout.status).toBe("active");
      expect(w1.rollout.trafficPct).toBe(1);
      expect(w1.rollout.breachStreak).toBe(1);
    }

    // Recovery window resets breachStreak cleanly
    clock.advance(30_000);
    const wRecover = controller.recordWindow("rel_hysteresis", {
      error5xxRate: 0.001,
      http429Rate: 0.01,
      p95LatencyMs: 180,
      leakGuardAnomalies: 0,
      stopRate: 0.01,
      heldForStaffRate: 0.03,
    });
    expect(wRecover.ok).toBe(true);
    if (wRecover.ok) {
      expect(wRecover.rolledBack).toBe(false);
      expect(wRecover.rollout.breachStreak).toBe(0);
      expect(wRecover.rollout.transientBreachCount).toBe(1);
    }

    // (b) 3 consecutive breach windows roll back traffic to 0% in <120s
    const s1 = controller.recordWindow("rel_hysteresis", {
      error5xxRate: 0.06,
      http429Rate: 0.02,
      p95LatencyMs: 2100,
      leakGuardAnomalies: 0,
      stopRate: 0.01,
      heldForStaffRate: 0.05,
    });
    expect(s1.ok && !s1.rolledBack).toBe(true);
    clock.advance(30_000);
    const s2 = controller.recordWindow("rel_hysteresis", {
      error5xxRate: 0.07,
      http429Rate: 0.02,
      p95LatencyMs: 2200,
      leakGuardAnomalies: 0,
      stopRate: 0.01,
      heldForStaffRate: 0.05,
    });
    expect(s2.ok && !s2.rolledBack).toBe(true);
    clock.advance(30_000);
    const s3 = controller.recordWindow("rel_hysteresis", {
      error5xxRate: 0.08,
      http429Rate: 0.02,
      p95LatencyMs: 2400,
      leakGuardAnomalies: 0,
      stopRate: 0.01,
      heldForStaffRate: 0.05,
    });
    expect(s3.ok).toBe(true);
    if (s3.ok) {
      expect(s3.rolledBack).toBe(true);
      expect(s3.rollout.status).toBe("rolled_back");
      expect(s3.rollout.trafficPct).toBe(0);
      expect(s3.rollout.rollbackLatencyMs).toBe(60_000);
      expect(s3.rollout.rollbackLatencyMs!).toBeLessThan(CANARY_ROLLBACK_SLA_MS);
      expect(s3.rollout.rollbackSlaMet).toBe(true);
    }

    // Progressive soak promotion (1% -> 10% -> 50% -> 100%) on Tier-1 (48h total -> 16h per stage)
    const soakStart = controller.startRollout({
      releaseId: "rel_soak_t1",
      tier: "Tier1Routine",
      commitSha: COMMIT_SHA,
      artifactDigestSha256: DIGEST_SHA256,
      provenance: VALID_PROVENANCE,
      humanApprovals: 1,
      tsOfficerApproved: false,
    });
    expect(soakStart.ok).toBe(true);
    expect(controller.promoteStage("rel_soak_t1")).toMatchObject({ ok: false, code: "SOAK_DURATION_NOT_MET" });

    for (const expectedPct of [10, 50, 100]) {
      clock.advance(16 * HOUR);
      const promoted = controller.promoteStage("rel_soak_t1");
      expect(promoted.ok).toBe(true);
      if (promoted.ok) {
        expect(promoted.rollout.trafficPct).toBe(expectedPct);
      }
    }
    expect(controller.getRollout("rel_soak_t1")?.status).toBe("promoted");
  });
});
