import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { AgeAuthority } from "../src/age-authority.ts";
import { SelfEvolutionEngine } from "../src/self-evolution.ts";
import { DemandMiner, HumanGatedSynthesizer, type RawDemandSignal } from "../src/self-evolution/index.ts";

const START_MS = Date.parse("2026-12-01T12:00:00Z");
const signals = (topic: string, prefix: string): RawDemandSignal[] =>
  Array.from({ length: 26 }, (_, i) => ({
    signalId: `${prefix}_sig_${i}`, topic, city: "nyc", source: "supply_gap" as const,
    memberId: `${prefix}_member_${i}`,
    memberAgeEvidence: { personId: `${prefix}_member_${i}`, birthDate: "1994-05-14", statedAge: 32 },
    anonymizedSummary: "Adult members want recurring weekend running-club RSVPs",
    estimatedMonthlyValueUsd: 18,
  }));

describe("synthesizer half-year key canonicalisation", () => {
  test("respellings share one cap bucket and malformed keys are rejected", () => {
    const clock = new SimClock(START_MS);
    const ageAuthority = new AgeAuthority({ clock });
    const engine = new SelfEvolutionEngine({ clock, ageAuthority });
    const miner = new DemandMiner({ clock, ageAuthority, engine });
    const synthesizer = new HumanGatedSynthesizer({ clock, engine, hostEnv: { NODE_ENV: "test" } });
    const report = miner.mineQuarterlyMemos({
      quarter: "2026-Q4",
      signals: [...signals("cap_a", "a"), ...signals("cap_b", "b"), ...signals("cap_c", "c")],
    });
    expect(report.proposals.length).toBe(3);
    const attempt = (memo: (typeof report.proposals)[number], halfYearKey: string, n: number) =>
      synthesizer.synthesizeApprovedProposal({
        memo,
        scopeLock: { humanScopeApproved: true, ceoCtoApprover: "ceo_founder", complianceApprover: "cco_counsel", lockJsonDigest: `sha256:lock${n}`, halfYearKey },
        candidateSpecPath: `spec/cap${n}.md`, prototypePreviewId: `proto_${n}`,
        author: { authorAgentId: "agent-author", diffSummary: "Add serializer", reproTestPath: "packages/corporation/test/repro.test.ts" },
        verifier: {
          verifierAgentId: "agent-verifier", independentTestPath: "packages/corporation/test/independent.test.ts",
          independentAssertionsCount: 5, adversarialChecksPassed: true,
          gates: { check: true, specCheckGenerated: true, typecheck: true, sim: true, security: true, testIntegration: true, emulateAudit: true },
        },
      });
    expect(attempt(report.proposals[0]!, "2026-H2", 1).ok).toBe(true);
    expect(attempt(report.proposals[1]!, "2026/h2", 2).ok).toBe(true);
    expect(synthesizer.getHalfYearApprovedCount(" 2026h2 ")).toBe(2);
    const third = attempt(report.proposals[2]!, "2026_h2", 3);
    expect(third.ok).toBe(false);
    if (!third.ok) expect(third.code).toBe("HALF_YEAR_CAP_EXCEEDED");
    const malformed = attempt(report.proposals[2]!, "2026-Q3", 4);
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) expect(malformed.code).toBe("HALF_YEAR_KEY_INVALID");
  });
});
