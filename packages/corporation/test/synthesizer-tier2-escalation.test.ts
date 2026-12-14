import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { AgeAuthority } from "../src/age-authority.ts";
import { SelfEvolutionEngine } from "../src/self-evolution.ts";
import { DemandMiner, HumanGatedSynthesizer, type RawDemandSignal } from "../src/self-evolution/index.ts";

const START_MS = Date.parse("2026-11-25T12:00:00Z");

function makeSignals(topic: string, prefix: string, count = 25): RawDemandSignal[] {
  return Array.from({ length: count }, (_, i) => ({
    signalId: `${prefix}_sig_${i}`,
    topic,
    city: "nyc",
    source: "supply_gap",
    memberId: `${prefix}_adult_${i}`,
    memberAgeEvidence: { personId: `${prefix}_adult_${i}`, birthDate: "1995-03-10" },
    anonymizedSummary: "Routine adult dinner club demand",
    estimatedMonthlyValueUsd: 20,
  }));
}

const PASSING_VERIFIER = {
  verifierAgentId: "verifier_agent_1",
  independentTestPath: "packages/corporation/test/verify-tier2.test.ts",
  independentAssertionsCount: 3,
  adversarialChecksPassed: true,
  gates: {
    check: true,
    specCheckGenerated: true,
    typecheck: true,
    sim: true,
    security: true,
    testIntegration: true,
    emulateAudit: true,
  },
};

describe("HumanGatedSynthesizer protected scope escalation guard", () => {
  test("refuses Tier-2 runtimeConfigDiffs and protected candidateSpecPath on a routine memo without advancing phase or consuming cap", () => {
    const clock = new SimClock(START_MS);
    const ageAuthority = new AgeAuthority({ clock });
    const engine = new SelfEvolutionEngine({ clock, ageAuthority });
    const miner = new DemandMiner({ clock, ageAuthority, engine });
    const synth = new HumanGatedSynthesizer({ clock, engine, hostEnv: {} });

    const report = miner.mineQuarterlyMemos({
      quarter: "2026-Q4",
      signals: [...makeSignals("supper_club_a", "a"), ...makeSignals("supper_club_b", "b")],
    });
    const memoA = report.proposals.find((m) => m.topic === "supper_club_a")!;
    const memoB = report.proposals.find((m) => m.topic === "supper_club_b")!;

    const diffEscalation = synth.synthesizeApprovedProposal({
      memo: memoA,
      scopeLock: {
        humanScopeApproved: true,
        ceoCtoApprover: "ceo_1",
        complianceApprover: "compliance_1",
        lockJsonDigest: "sha256:lockA",
        halfYearKey: "2026-H2",
      },
      candidateSpecPath: "spec/supperClub.md",
      prototypePreviewId: "proto_a",
      author: {
        authorAgentId: "author_agent_1",
        diffSummary: "Adjust age policy threshold",
        reproTestPath: "packages/corporation/test/repro-a.test.ts",
        runtimeConfigDiffs: [
          { kind: "safety_policy", target: "packages/core/src/policy.ts", summary: "modify age policy" },
        ],
      },
      verifier: PASSING_VERIFIER,
    });
    expect(diffEscalation.ok).toBe(false);
    if (!diffEscalation.ok) expect(diffEscalation.code).toBe("PROTECTED_SCOPE_ESCALATION");
    expect(engine.getProposal(memoA.proposal.proposalId)?.state.phase).toBe("EvoProposedMemo");

    const specEscalation = synth.synthesizeApprovedProposal({
      memo: memoB,
      scopeLock: {
        humanScopeApproved: true,
        ceoCtoApprover: "ceo_1",
        complianceApprover: "compliance_1",
        lockJsonDigest: "sha256:lockB",
        halfYearKey: "2026-H2",
      },
      candidateSpecPath: "spec/memberAge.md",
      prototypePreviewId: "proto_b",
      author: {
        authorAgentId: "author_agent_1",
        diffSummary: "Modify memberAge spec",
        reproTestPath: "packages/corporation/test/repro-b.test.ts",
      },
      verifier: PASSING_VERIFIER,
    });
    expect(specEscalation.ok).toBe(false);
    if (!specEscalation.ok) expect(specEscalation.code).toBe("PROTECTED_SCOPE_ESCALATION");
    expect(engine.getProposal(memoB.proposal.proposalId)?.state.phase).toBe("EvoProposedMemo");
    expect(synth.getHalfYearApprovedCount("2026-H2")).toBe(0);
  });

  test("allows synthesis within an already Tier-2 AgePolicy memo and enforces dual Maintainer + T&S Officer merge sign-off", () => {
    const clock = new SimClock(START_MS);
    const ageAuthority = new AgeAuthority({ clock });
    const engine = new SelfEvolutionEngine({ clock, ageAuthority });
    const miner = new DemandMiner({ clock, ageAuthority, engine });
    const synth = new HumanGatedSynthesizer({ clock, engine, hostEnv: {} });

    const report = miner.mineQuarterlyMemos({
      quarter: "2026-Q4",
      signals: makeSignals("age_verification_update", "age"),
      changedPathsByTopic: {
        age_verification_update: ["packages/core/src/policy.ts"],
      },
    });
    const memo = report.proposals[0]!;
    expect(memo.proposal.state.tier).toBe("Tier2Protected");

    const synthRes = synth.synthesizeApprovedProposal({
      memo,
      scopeLock: {
        humanScopeApproved: true,
        ceoCtoApprover: "ceo_1",
        complianceApprover: "compliance_1",
        lockJsonDigest: "sha256:lockAge",
        halfYearKey: "2026-H2",
      },
      candidateSpecPath: "spec/memberAge.md",
      prototypePreviewId: "proto_age",
      author: {
        authorAgentId: "author_agent_1",
        diffSummary: "Tighten adult verification check",
        reproTestPath: "packages/corporation/test/repro-age.test.ts",
        runtimeConfigDiffs: [
          { kind: "safety_policy", target: "packages/core/src/policy.ts", summary: "tighten check" },
        ],
      },
      verifier: PASSING_VERIFIER,
    });
    expect(synthRes.ok).toBe(true);
    if (!synthRes.ok) return;
    expect(synthRes.bundle.draftPr.tier).toBe("Tier2Protected");
    expect(synthRes.bundle.proposal.state.tier).toBe("Tier2Protected");

    const proposalId = memo.proposal.proposalId;
    expect(engine.deployCanary(proposalId).ok).toBe(true);
    for (let i = 0; i < 3; i += 1) {
      expect(engine.advanceCanary(proposalId, { errorRate: 0, invariantViolations: 0 }).ok).toBe(true);
    }
    expect(
      engine.recordBountiedAdultQa(proposalId, {
        adultTestersVerified: true,
        testerIds: ["qa_adult_1"],
        stripeUsdFiatOnly: true,
        totalBountyUsdCents: 5000,
        receiptsComplete: true,
        specQaReceiptIds: ["qa_age_1"],
        criticalDefects: 0,
      }).ok,
    ).toBe(true);

    const singleMerge = engine.mergeWithHumanSignOff(proposalId, "maintainer_1", true);
    expect(singleMerge.ok).toBe(false);
    if (!singleMerge.ok) expect(singleMerge.code).toBe("TIER2_DUAL_SIGNOFF_REQUIRED");

    const dualMerge = engine.mergeWithHumanSignOff(proposalId, "maintainer_1", true, undefined, {
      reviewer: "ts_officer_1",
      role: "ts_compliance_officer",
    });
    expect(dualMerge.ok).toBe(true);
  });
});
