import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { AgeAuthority } from "../src/age-authority.ts";
import { SelfEvolutionEngine } from "../src/self-evolution.ts";
import { DemandMiner, HumanGatedSynthesizer, type RawDemandSignal } from "../src/self-evolution/index.ts";

const START_MS = Date.parse("2026-12-01T12:00:00Z");

describe("synthesizer retry after a failed verifier gate", () => {
  test("a gate failure does not strand the approved proposal or burn a second half-year slot", () => {
    const clock = new SimClock(START_MS);
    const ageAuthority = new AgeAuthority({ clock });
    const engine = new SelfEvolutionEngine({ clock, ageAuthority });
    const miner = new DemandMiner({ clock, ageAuthority, engine });
    const synthesizer = new HumanGatedSynthesizer({ clock, engine, hostEnv: { NODE_ENV: "test" } });
    const signals: RawDemandSignal[] = Array.from({ length: 26 }, (_, i) => ({
      signalId: `retry_sig_${i}`,
      topic: "retry_feature",
      city: "nyc",
      source: "supply_gap" as const,
      memberId: `retry_member_${i}`,
      memberAgeEvidence: { personId: `retry_member_${i}`, birthDate: "1994-05-14", statedAge: 32 },
      anonymizedSummary: "Adult members want recurring weekend running-club RSVPs",
      estimatedMonthlyValueUsd: 18,
    }));
    const report = miner.mineQuarterlyMemos({ quarter: "2026-Q4", signals });
    expect(report.proposals.length).toBe(1);
    const memo = report.proposals[0]!;

    const attempt = (security: boolean) =>
      synthesizer.synthesizeApprovedProposal({
        memo,
        scopeLock: {
          humanScopeApproved: true,
          ceoCtoApprover: "ceo_founder",
          complianceApprover: "cco_counsel",
          lockJsonDigest: "sha256:lock-retry",
          halfYearKey: "2026-H2",
        },
        candidateSpecPath: "spec/retryFeature.md",
        prototypePreviewId: "proto_retry",
        author: {
          authorAgentId: "agent-author",
          diffSummary: "Add serializer",
          reproTestPath: "packages/corporation/test/repro.test.ts",
        },
        verifier: {
          verifierAgentId: "agent-verifier",
          independentTestPath: "packages/corporation/test/independent.test.ts",
          independentAssertionsCount: 5,
          adversarialChecksPassed: true,
          gates: {
            check: true,
            specCheckGenerated: true,
            typecheck: true,
            sim: true,
            security,
            testIntegration: true,
            emulateAudit: true,
          },
        },
      });

    const failed = attempt(false);
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.code).toBe("FORMAL_GATES_INCOMPLETE");

    // The verifier fixes the failing gate and re-runs: the same approved
    // proposal must resume instead of being rejected for its phase.
    const retried = attempt(true);
    expect(retried.ok).toBe(true);
    if (retried.ok) expect(retried.bundle.proposal.state.phase).toBe("EvoGatesPassed");
    expect(synthesizer.getHalfYearApprovedCount("2026-H2")).toBe(1);
  });
});
