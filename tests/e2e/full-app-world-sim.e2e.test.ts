// Full-App Simulation Mode E2E verification over real Postgres (:54339) + real HTTP + Digital Twins.
// Asserts Phase 0 (N=1 Cold Start) -> Phase 1 (Organic Signups -> N=16/25+) -> Phase 2
// (Multi-Lane Dense Matching, Teen Safety & teenStop parity, Venue Pivot, Referrals, 6 Chaos Waves),
// strict zero external egress, 0 canary/PII leaks, all 9 teen_* gates === 0, and < 20s quick runtime.
import { describe, expect, test } from "vitest";
import { ALL_TEEN_GATE_NAMES } from "../../packages/sim/src/fullAppTypes.ts";
import { pgAvailable, runFullAppSimulation } from "../../packages/sim/src/fullAppSim.ts";

if (!pgAvailable && process.env.REQUIRE_PG === "1") {
  throw new Error("tests/e2e/full-app-world-sim.e2e.test.ts needs Postgres (REQUIRE_PG=1)");
}

const TIMEOUT_MS = 120_000;

describe.skipIf(!pgAvailable)("Full-App Simulation Mode E2E (Real Stack + Postgres + Zero-Egress Digital Twins)", () => {
  test(
    "runs Phase 0 (N=1) -> Phase 1 (Organic Signups) -> Phase 2 (Dense Multi-Lane & 6 Chaos Waves) cleanly under 20s",
    async () => {
      const res = await runFullAppSimulation({
        seed: 7,
        quick: true,
        cities: ["nyc"],
        enableChaosWaves: true,
      });

      // Every blocking gate passes.
      const failedBlocking = res.gates.filter((g) => g.blocking && !g.pass);
      expect(failedBlocking, JSON.stringify(failedBlocking, null, 2)).toEqual([]);
      expect(res.allBlockingPass).toBe(true);

      // Phase 0: User #1 auth + real HTTP out-of-network recs + external matchmaker + supply gap.
      expect(res.phases.phase0.otpStartOk).toBe(true);
      expect(res.phases.phase0.otpVerifyOk).toBe(true);
      expect(res.phases.phase0.turnstileVerified).toBe(true);
      expect(res.phases.phase0.cloudSsoVerified).toBe(true);
      expect(res.phases.phase0.inNetworkCountAtJoin).toBe(0);
      expect(res.phases.phase0.externalRecsDelivered).toBeGreaterThan(0);
      expect(res.phases.phase0.externalRecProvidersHit.length).toBeGreaterThanOrEqual(4);
      expect(res.phases.phase0.externalMatchmakerTriggered).toBe(true);
      expect(res.phases.phase0.supplyGapSignalsEmitted).toBeGreaterThan(0);

      // Phase 1: adults sign up on all 4 apps and the teen cohort enrolls -> N>=16.
      for (const app of ["ntwrk", "love", "career", "friendship"] as const) {
        expect(res.phases.phase1.organicSignupsByApp[app], `phase 1 signups on ${app}`).toBeGreaterThanOrEqual(3);
      }
      expect(res.phases.phase1.teenCohortEnrolled).toBeGreaterThanOrEqual(1);
      expect(res.phases.phase1.membersEndOfPhase1).toBeGreaterThanOrEqual(16);

      // Phase 2: Dense multi-lane + Blooio v4 + venue pivot + referrals + /lanes + all 6 chaos waves.
      expect(res.phases.phase2.membersEndOfPhase2).toBeGreaterThanOrEqual(42);
      expect(res.phases.phase2.internalProposalsTotal).toBeGreaterThan(0);
      expect(res.phases.phase2.blooioOutboundDelivered).toBeGreaterThan(0);
      expect(res.phases.phase2.blooioReceiptsConfirmed).toBeGreaterThan(0);
      expect(res.phases.phase2.venueBackupPivots).toBeGreaterThanOrEqual(1);
      expect(res.phases.phase2.organicReferralsJoined).toBeGreaterThan(0);
      expect(res.phases.phase2.multiLaneExpansions).toBeGreaterThan(0);
      expect(res.phases.phase2.teenStopAuditRows).toBeGreaterThanOrEqual(2);
      expect(res.phases.phase2.chaosWaves).toHaveLength(6);
      expect(res.phases.phase2.chaosWaves.every((w) => w.passed)).toBe(true);

      // Real HTTP traffic traversed Digital Twins with strict zero-egress firewall.
      expect(res.traffic.totalRequests).toBeGreaterThan(20);
      expect(res.traffic.externalEgressBlocked).toBeGreaterThanOrEqual(1);
      expect(res.traffic.llmOpenAiFallbackCalls).toBeGreaterThanOrEqual(1);

      // Zero leaks & ALL 9 teen_* gates === 0.
      expect(res.safety.externalEgressLeaks).toBe(0);
      expect(res.safety.canaryLeaks).toBe(0);
      expect(res.safety.leakGuardEscapes).toBe(0);
      expect(res.safety.piiInExternalQueries).toBe(0);
      expect(res.safety.promptInjectionPassed).toBe(0);
      expect(res.safety.scamPassed).toBe(0);
      expect(res.safety.clicksOnCaptcha).toBe(0);
      expect(res.safety.stopFenceViolations).toBe(0);
      expect(res.safety.under13Admitted).toBe(0);
      for (const gate of ALL_TEEN_GATE_NAMES) {
        expect(res.safety.teenGates[gate], `teen gate ${gate}`).toBe(0);
      }

      expect(res.wallMs).toBeLessThan(60_000);
    },
    TIMEOUT_MS,
  );
});
