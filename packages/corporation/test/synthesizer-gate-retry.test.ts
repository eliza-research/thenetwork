import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { AgeAuthority } from "../src/age-authority.ts";
import { SelfEvolutionEngine } from "../src/self-evolution.ts";
import { DemandMiner, HumanGatedSynthesizer, type RawDemandSignal } from "../src/self-evolution/index.ts";

const START_MS = Date.parse("2026-12-01T12:00:00Z");

function makeHarness() {
  const clock = new SimClock(START_MS);
  const ageAuthority = new AgeAuthority({ clock });
  const engine = new SelfEvolutionEngine({ clock, ageAuthority });
  const miner = new DemandMiner({ clock, ageAuthority, engine });
  const synthesizer = new HumanGatedSynthesizer({ clock, engine, hostEnv: { NODE_ENV: "test" } });

  const makeMemo = (topic: string) => {
    const signals: RawDemandSignal[] = Array.from({ length: 26 }, (_, i) => ({
      signalId: `${topic}_sig_${i}`,
      topic,
      city: "nyc",
      source: "supply_gap" as const,
      memberId: `${topic}_member_${i}`,
      memberAgeEvidence: { personId: `${topic}_member_${i}`, birthDate: "1994-05-14", statedAge: 32 },
      anonymizedSummary: "Adult members want recurring weekend running-club RSVPs",
      estimatedMonthlyValueUsd: 18,
    }));
    const report = miner.mineQuarterlyMemos({ quarter: "2026-Q4", signals });
    expect(report.proposals.length).toBe(1);
    return report.proposals[0]!;
  };

  const attempt = (
    memo: ReturnType<typeof makeMemo>,
    opts: {
      security?: boolean;
      halfYearKey?: string;
      lockJsonDigest?: string;
      candidateSpecPath?: string;
      synth?: HumanGatedSynthesizer;
    } = {},
  ) =>
    (opts.synth ?? synthesizer).synthesizeApprovedProposal({
      memo,
      scopeLock: {
        humanScopeApproved: true,
        ceoCtoApprover: "ceo_founder",
        complianceApprover: "cco_counsel",
        lockJsonDigest: opts.lockJsonDigest ?? "sha256:lock-retry",
        halfYearKey: opts.halfYearKey ?? "2026-H2",
      },
      candidateSpecPath: opts.candidateSpecPath ?? "spec/retryFeature.md",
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
          security: opts.security ?? true,
          testIntegration: true,
          emulateAudit: true,
        },
      },
    });

  return { clock, engine, synthesizer, makeMemo, attempt };
}

describe("synthesizer retry after a failed verifier gate", () => {
  test("a gate failure does not strand the approved proposal or burn a second half-year slot", () => {
    const { synthesizer, makeMemo, attempt } = makeHarness();
    const memo = makeMemo("retry_feature");

    const failed = attempt(memo, { security: false });
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.code).toBe("FORMAL_GATES_INCOMPLETE");

    // The verifier fixes the failing gate and re-runs: the same approved
    // proposal must resume instead of being rejected for its phase.
    const retried = attempt(memo, { security: true });
    expect(retried.ok).toBe(true);
    if (retried.ok) expect(retried.bundle.proposal.state.phase).toBe("EvoGatesPassed");
    expect(synthesizer.getHalfYearApprovedCount("2026-H2")).toBe(1);
  });

  test("a retry under a differently-spelled halfYearKey releases no other proposal's slot", () => {
    const { synthesizer, makeMemo, attempt } = makeHarness();
    const memoA = makeMemo("retry_spelling_a");
    const memoB = makeMemo("retry_spelling_b");

    // A is charged under one spelling and fails its gate; B succeeds under
    // the canonical spelling. Both spellings name the same half-year.
    const failedA = attempt(memoA, { security: false, halfYearKey: "2026_h2" });
    expect(failedA.ok).toBe(false);
    const okB = attempt(memoB, { halfYearKey: "2026-H2" });
    expect(okB.ok).toBe(true);
    expect(synthesizer.getHalfYearApprovedCount("2026-H2")).toBe(2);

    // A retries under yet another spelling: it must resume its own slot,
    // not free B's or charge a third.
    const retriedA = attempt(memoA, { halfYearKey: "2026-h2" });
    expect(retriedA.ok).toBe(true);
    expect(synthesizer.getHalfYearApprovedCount("2026-H2")).toBe(2);
    expect(synthesizer.getHalfYearApprovedCount("2026_h2")).toBe(2);
  });

  test("a synthesizeSpecPatch failure after approval is resumable on retry", () => {
    const { engine, synthesizer, makeMemo, attempt } = makeHarness();
    const memo = makeMemo("retry_synthesis_failure");

    const original = engine.synthesizeSpecPatch.bind(engine);
    let failSynthesis = true;
    engine.synthesizeSpecPatch = (proposalId: string, diffSummary?: string) =>
      failSynthesis
        ? { ok: false as const, code: "SYNTHESIS_NOT_ALLOWED", reason: "simulated synthesis failure" }
        : original(proposalId, diffSummary);

    const failed = attempt(memo);
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.code).toBe("SYNTHESIS_NOT_ALLOWED");
    expect(synthesizer.getHalfYearApprovedCount("2026-H2")).toBe(1);

    failSynthesis = false;
    const retried = attempt(memo);
    expect(retried.ok).toBe(true);
    if (retried.ok) expect(retried.bundle.proposal.state.phase).toBe("EvoGatesPassed");
    expect(synthesizer.getHalfYearApprovedCount("2026-H2")).toBe(1);
  });

  test("a resume must keep the approved scope lock, not ride it to a different one", () => {
    const { synthesizer, makeMemo, attempt } = makeHarness();
    const memo = makeMemo("retry_lock_binding");

    const failed = attempt(memo, { security: false });
    expect(failed.ok).toBe(false);

    for (const changed of [
      { lockJsonDigest: "sha256:other-lock" },
      { candidateSpecPath: "spec/otherFeature.md" },
      { halfYearKey: "2027-H1" },
    ]) {
      const rejected = attempt(memo, changed);
      expect(rejected.ok).toBe(false);
      if (!rejected.ok) expect(rejected.code).toBe("HUMAN_SCOPE_APPROVAL_REQUIRED");
    }
    expect(synthesizer.getHalfYearApprovedCount("2026-H2")).toBe(1);
    expect(synthesizer.getHalfYearApprovedCount("2027-H1")).toBe(0);

    const retried = attempt(memo);
    expect(retried.ok).toBe(true);
    expect(synthesizer.getHalfYearApprovedCount("2026-H2")).toBe(1);
  });

  test("a fresh synthesizer over the same engine fails closed instead of double-charging", () => {
    const { clock, engine, synthesizer, makeMemo, attempt } = makeHarness();
    const memo = makeMemo("retry_restart");

    const failed = attempt(memo, { security: false });
    expect(failed.ok).toBe(false);
    expect(synthesizer.getHalfYearApprovedCount("2026-H2")).toBe(1);

    // The resume record is in-memory: after a restart the new synthesizer
    // cannot prove which slot was charged, so it must refuse rather than
    // approve or charge the proposal a second time.
    const restarted = new HumanGatedSynthesizer({ clock, engine, hostEnv: { NODE_ENV: "test" } });
    const rejected = attempt(memo, { synth: restarted });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.code).toBe("HUMAN_SCOPE_APPROVAL_REQUIRED");
    expect(restarted.getHalfYearApprovedCount("2026-H2")).toBe(0);
  });
});
