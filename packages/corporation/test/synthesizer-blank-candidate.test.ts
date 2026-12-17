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

function setup(topic: string) {
  const clock = new SimClock(START_MS);
  const ageAuthority = new AgeAuthority({ clock });
  const engine = new SelfEvolutionEngine({ clock, ageAuthority });
  const miner = new DemandMiner({ clock, ageAuthority, engine });
  const synthesizer = new HumanGatedSynthesizer({ clock, engine, hostEnv: { NODE_ENV: "test" } });
  const report = miner.mineQuarterlyMemos({ quarter: "2026-Q4", signals: signals(topic, "a") });
  expect(report.proposals.length).toBe(1);
  const attempt = (candidateSpecPath: string, prototypePreviewId: string) =>
    synthesizer.synthesizeApprovedProposal({
      memo: report.proposals[0]!,
      scopeLock: { humanScopeApproved: true, ceoCtoApprover: "ceo_founder", complianceApprover: "cco_counsel", lockJsonDigest: "sha256:lock1", halfYearKey: "2026-H2" },
      candidateSpecPath, prototypePreviewId,
      author: { authorAgentId: "agent-author", diffSummary: "Add serializer", reproTestPath: "packages/corporation/test/repro.test.ts" },
      verifier: {
        verifierAgentId: "agent-verifier", independentTestPath: "packages/corporation/test/independent.test.ts",
        independentAssertionsCount: 5, adversarialChecksPassed: true,
        gates: { check: true, specCheckGenerated: true, typecheck: true, sim: true, security: true, testIntegration: true, emulateAudit: true },
      },
    });
  return { synthesizer, attempt };
}

describe("synthesizer blank candidate inputs", () => {
  test("a blank candidate spec path or prototype preview id is refused before approval", () => {
    for (const [specPath, previewId] of [["", "proto_1"], ["   ", "proto_1"], ["spec/run-club.md", ""], ["spec/run-club.md", "  "]] as const) {
      const { synthesizer, attempt } = setup("run club");
      const res = attempt(specPath, previewId);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("CANDIDATE_SPEC_REQUIRED");
      expect(synthesizer.getHalfYearApprovedCount("2026-H2")).toBe(0);
    }
  });
});
