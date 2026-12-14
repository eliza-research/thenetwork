import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { AgeAuthority } from "../src/age-authority.ts";
import { SelfEvolutionEngine } from "../src/self-evolution.ts";
import { DemandMiner, HumanGatedSynthesizer } from "../src/self-evolution/index.ts";

describe("corp-synthesizer-assertions-nan", () => {
  test("corp-synthesizer-assertions-nan", () => {
    const clock = new SimClock(Date.parse("2026-12-01T12:00:00Z")); const ageAuthority = new AgeAuthority({ clock }); const engine = new SelfEvolutionEngine({ clock, ageAuthority }); const miner = new DemandMiner({ clock, ageAuthority, engine }); const synthesizer = new HumanGatedSynthesizer({ clock, engine, hostEnv: { NODE_ENV: "test" } }); const signals = Array.from({ length: 26 }, (_, i) => ({ signalId: `s${i}`, topic: "running club", city: "nyc", source: "supply_gap" as const, memberId: `m${i}`, memberAgeEvidence: { personId: `m${i}`, birthDate: "1994-05-14", statedAge: 32 }, anonymizedSummary: "Adult members want weekend running-club RSVPs", estimatedMonthlyValueUsd: 18 })); const memo = miner.mineQuarterlyMemos({ quarter: "2026-Q4", signals }).proposals[0]!; const attempt = (n: number) => synthesizer.synthesizeApprovedProposal({ memo, scopeLock: { humanScopeApproved: true, ceoCtoApprover: "ceo_founder", complianceApprover: "cco_counsel", lockJsonDigest: "sha256:lock1", halfYearKey: "2026-H2" }, candidateSpecPath: "spec/cap.md", prototypePreviewId: "proto_1", author: { authorAgentId: "agent-author", diffSummary: "Add serializer", reproTestPath: "packages/corporation/test/repro.test.ts" }, verifier: { verifierAgentId: "agent-verifier", independentTestPath: "packages/corporation/test/independent.test.ts", independentAssertionsCount: n, adversarialChecksPassed: true, gates: { check: true, specCheckGenerated: true, typecheck: true, sim: true, security: true, testIntegration: true, emulateAudit: true } } }); expect(attempt(Number.NaN)).toMatchObject({ ok: false, code: "VERIFIER_ASSERTIONS_INCOMPLETE" });
    expect(attempt(5).ok).toBe(true);
  });
});
