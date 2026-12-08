import { describe, expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import {
  antiFraudPayoutAllowed,
  banditMinStopSamples,
  banditStopKillTriggered,
  lawSmallSampleNoiseDoesNotTriggerBanditStopKill,
  lawTier0AndTier1NeverPaid,
  minPayableVestingTier,
} from "../../../packages/core/src/generated/marketingPolicy.ts";
import { AntiFraudEngine, detectSybilCluster, type SybilClaimNode } from "../src/antifraud.ts";
import {
  computeAgencyHoldbackRelease,
  createDefaultNycBanditArms,
  DEFAULT_BANDIT_POLICY,
  evaluateArmKillRules,
  recordBanditObservation,
  wilsonLowerConfidenceBound,
} from "../src/bandit.ts";
import {
  BANDIT_MAX_CPA_CENTS_BY_PHASE,
  DEFAULT_BANDIT_MAX_CPA_CENTS,
  resolveBanditMaxCpaCents,
} from "../src/constants.ts";

describe("Issue #1683: marketingPolicy tier>=2 alignment, hardened Sybil clustering, and bandit safety floors", () => {
  const baseMs = Date.parse("2026-12-01T12:00:00.000Z");

  test("reconciles spec/marketingPolicy.md and AntiFraudEngine so Tier-0 and Tier-1 payouts are deterministically $0", () => {
    expect(minPayableVestingTier).toBe(2);
    expect(antiFraudPayoutAllowed(0, 500, false, false, 0, 0, false, false, false)).toBe(false);
    expect(antiFraudPayoutAllowed(1, 500, false, false, 0, 0, false, false, false)).toBe(false);
    expect(antiFraudPayoutAllowed(2, 500, false, false, 0, 0, false, false, false)).toBe(true);
    expect(lawTier0AndTier1NeverPaid(0, 500, false, false, 0, 0, true, false, false)).toBe(true);
    expect(lawTier0AndTier1NeverPaid(1, 500, false, false, 0, 0, true, false, false)).toBe(true);

    const clock = new SimClock(baseMs + 30 * 86_400_000);
    const engine = new AntiFraudEngine({ clock });
    const createdAtIso = new Date(baseMs).toISOString();

    for (const tier of [0, 1] as const) {
      const res = engine.evaluateClaim({
        campaignId: "camp-tier-gate",
        personKey: `person-t${tier}`,
        workerId: "w-1",
        taskId: "t-1",
        vestingTier: tier,
        amountCents: 500,
        phoneLineType: "postpaid",
        trustedOperator: true,
        priorLifetimeCents: 0,
        annualWorkerCents: 0,
        hasW9: true,
        createdAtIso,
      });
      expect(res.status).toBe("rejected");
      expect(res.allowed).toBe(false);
      expect(res.payableCents).toBe(0);
      expect(res.reasons).toContain("vesting_tier_not_payable");
    }
  });

  test("defeats 1-public-RSVP Sybil ring bypass by requiring >= 2 independent bilateral organic interactions or IRL attendance", () => {
    const oneRsvpRing: SybilClaimNode[] = Array.from({ length: 5 }, (_, i) => ({
      id: `rsvp-claim-${i}`,
      personKey: `rsvp-person-${i}`,
      workerId: "worker-sybil",
      mediaHash: `unique-media-${i}`,
      subnetPrefix: "203.0.113",
      paidReferred: true,
      // Attacker previously bypassed conductance by setting organicAnchorVerified=true via 1 public RSVP
      organicAnchorVerified: true,
      bilateralOrganicInteractionCount: 1,
      verifiedIrlEventAttendance: false,
    }));

    const scan = detectSybilCluster(oneRsvpRing);
    expect(scan.clusters.length).toBeGreaterThanOrEqual(1);
    expect(scan.clusters[0]?.organicConductance).toBe(0);
    expect(scan.quarantinedClaimIds).toHaveLength(5);

    const clock = new SimClock(baseMs + 30 * 86_400_000);
    const engine = new AntiFraudEngine({ clock });
    const blockedT2 = engine.evaluateClaim({
      campaignId: "camp-rsvp",
      personKey: "rsvp-person-0",
      workerId: "worker-sybil",
      taskId: "task-rsvp",
      vestingTier: 2,
      amountCents: 500,
      phoneLineType: "postpaid",
      priorLifetimeCents: 0,
      annualWorkerCents: 0,
      hasW9: false,
      organicAnchorVerified: true,
      bilateralOrganicInteractionCount: 1,
      verifiedIrlEventAttendance: false,
      createdAtIso: new Date(baseMs).toISOString(),
    });
    expect(blockedT2.allowed).toBe(false);
    expect(blockedT2.payableCents).toBe(0);
    expect(blockedT2.reasons).toContain("insufficient_bilateral_organic_interactions");

    // Genuine cohort with >= 2 bilateral organic interactions is NOT falsely quarantined
    const organicGroup: SybilClaimNode[] = Array.from({ length: 4 }, (_, i) => ({
      id: `org-claim-${i}`,
      personKey: `org-person-${i}`,
      workerId: null,
      mediaHash: `org-media-${i}`,
      subnetPrefix: "198.51.100",
      paidReferred: true,
      bilateralOrganicInteractionCount: 2,
      verifiedIrlEventAttendance: false,
    }));
    expect(detectSybilCluster(organicGroup).quarantinedClaimIds).toHaveLength(0);
  });

  test("quarantines postpaid SIM-farm burst velocity, shared ASN, and shared device fingerprint clusters", () => {
    const simFarmBurst: SybilClaimNode[] = Array.from({ length: 4 }, (_, i) => ({
      id: `sim-burst-${i}`,
      personKey: `sim-person-${i}`,
      workerId: `worker-${i}`,
      mediaHash: `sim-media-${i}`,
      subnetPrefix: `10.10.${i}`, // rotated subnets
      phoneLineType: "postpaid",
      carrierBucket: "verizon-nyc-postpaid-batch-7",
      paidReferred: true,
      bilateralOrganicInteractionCount: 0,
      createdAtIso: new Date(baseMs + i * 2 * 60_000).toISOString(), // 4 postpaid claims in 6 minutes
    }));

    const burstScan = detectSybilCluster(simFarmBurst);
    expect(burstScan.quarantinedClaimIds).toHaveLength(4);
    expect(burstScan.clusters[0]?.reasons).toContain("postpaid_sim_farm_burst_velocity");

    const deviceRing: SybilClaimNode[] = [
      {
        id: "dev-1",
        personKey: "dev-person-1",
        workerId: "w-1",
        mediaHash: "m-1",
        deviceFingerprint: "fp-shared-iphone-99",
        paidReferred: true,
        bilateralOrganicInteractionCount: 0,
      },
      {
        id: "dev-2",
        personKey: "dev-person-2",
        workerId: "w-2",
        mediaHash: "m-2",
        deviceFingerprint: "fp-shared-iphone-99",
        paidReferred: true,
        bilateralOrganicInteractionCount: 0,
      },
    ];
    const devScan = detectSybilCluster(deviceRing);
    expect(devScan.quarantinedClaimIds).toEqual(["dev-1", "dev-2"]);
    expect(devScan.clusters[0]?.reasons.some((r) => r.startsWith("shared_device_fingerprint_cluster"))).toBe(true);

    const asnRing: SybilClaimNode[] = Array.from({ length: 3 }, (_, i) => ({
      id: `asn-${i}`,
      personKey: `asn-person-${i}`,
      workerId: `w-asn-${i}`,
      mediaHash: `asn-media-${i}`,
      asn: "AS14061",
      paidReferred: true,
      bilateralOrganicInteractionCount: 0,
    }));
    const asnScan = detectSybilCluster(asnRing);
    expect(asnScan.quarantinedClaimIds).toHaveLength(3);
    expect(asnScan.clusters[0]?.reasons).toContain("shared_asn_sybil_cluster");
  });

  test("bandit STOP auto-kill does NOT kill on 3 STOPs / 50 sends noise, but kills deterministically on >5% Wilson LCB or n>=200 breach", () => {
    expect(banditMinStopSamples).toBe(200);
    expect(DEFAULT_BANDIT_POLICY.minExposuresBeforeStopKill).toBe(200);
    expect(wilsonLowerConfidenceBound(3, 50)).toBeLessThan(0.05);
    expect(wilsonLowerConfidenceBound(10, 50)).toBeGreaterThan(0.05);
    expect(lawSmallSampleNoiseDoesNotTriggerBanditStopKill(50, 3, 500)).toBe(true);
    expect(banditStopKillTriggered(50, 3, 500, 200, false)).toBe(false);
    expect(banditStopKillTriggered(50, 10, 500, 200, true)).toBe(true);

    const baseArm = createDefaultNycBanditArms("camp-bandit", new Date(baseMs).toISOString())[0];
    if (!baseArm) throw new Error("Expected default NYC bandit arm");

    // 3 STOPs / 50 sends = 6% raw, Wilson LCB ~2.06% <= 5% -> must NOT kill
    const noisyArm = recordBanditObservation(
      baseArm,
      { exposures: 50, stopCount: 3, verifiedT2Joins: 4, spentCents: 2_000 },
      new Date(baseMs + 3_600_000).toISOString(),
    );
    expect(noisyArm.state).toBe("active");
    expect(noisyArm.killReason).toBeNull();

    // 10 STOPs / 50 sends = 20% raw, Wilson LCB ~11.24% > 5% -> must kill deterministically
    const trueSpikeArm = recordBanditObservation(
      baseArm,
      { exposures: 50, stopCount: 10, verifiedT2Joins: 1, spentCents: 2_000 },
      new Date(baseMs + 3_600_000).toISOString(),
    );
    expect(trueSpikeArm.state).toBe("halted_safety");
    expect(trueSpikeArm.killReason).toContain("stop_rate_wilson_lcb_exceeded");

    // 10 STOPs / 200 sends = exactly 5.0% ceiling -> stays active
    const atCeilingArm = evaluateArmKillRules({ ...baseArm, exposures: 200, stopCount: 10 });
    expect(atCeilingArm.state).toBe("active");

    // 11 STOPs / 200 sends = 5.5% > 5.0% at n >= 200 -> halted_safety
    const aboveCeilingArm = evaluateArmKillRules({ ...baseArm, exposures: 200, stopCount: 11 });
    expect(aboveCeilingArm.state).toBe("halted_safety");
    expect(aboveCeilingArm.killReason).toContain("stop_rate_exceeded");
  });

  test("enforces D14 delayed-reward updates, 50% agency holdback release, and phase-configurable CPA ceilings", () => {
    const baseArm = createDefaultNycBanditArms("camp-d14", new Date(baseMs).toISOString())[0];
    if (!baseArm) throw new Error("Expected default NYC bandit arm");

    // Immature (< D14) or Sybil-quarantined outcomes must NOT credit Thompson Sampling alpha
    // nor inflate beta by miscounting withheld joins as failures
    const immature = recordBanditObservation(
      baseArm,
      { exposures: 10, verifiedT2Joins: 5, verifiedT3Matches: 2, outcomeMaturityDays: 7 },
      new Date(baseMs + 7 * 86_400_000).toISOString(),
    );
    expect(immature.alpha).toBe(baseArm.alpha);
    expect(immature.beta).toBe(baseArm.beta);
    expect(immature.verifiedT2Joins).toBe(0);

    const sybilObs = recordBanditObservation(
      baseArm,
      { exposures: 10, verifiedT2Joins: 5, outcomeMaturityDays: 14, sybilQuarantined: true },
      new Date(baseMs + 14 * 86_400_000).toISOString(),
    );
    expect(sybilObs.alpha).toBe(baseArm.alpha);
    expect(sybilObs.beta).toBe(baseArm.beta);
    expect(sybilObs.verifiedT2Joins).toBe(0);

    const mature = recordBanditObservation(
      baseArm,
      { exposures: 10, verifiedT2Joins: 5, outcomeMaturityDays: 14, sybilQuarantined: false },
      new Date(baseMs + 14 * 86_400_000).toISOString(),
    );
    expect(mature.alpha).toBe(baseArm.alpha + 5);
    expect(mature.beta).toBe(baseArm.beta + 5);
    expect(mature.verifiedT2Joins).toBe(5);

    // 50% agency payout holdback until Day-15 retention (<= 15% no-show)
    const day14Hold = computeAgencyHoldbackRelease({
      grossPayoutCents: 100_000,
      dayOfCampaign: 14,
      directNoShowRate: 0.1,
    });
    expect(day14Hold).toEqual({
      holdbackLocked: true,
      immediatePayableCents: 50_000,
      heldBackCents: 50_000,
      releasedCents: 0,
    });

    const day15HighNoShow = computeAgencyHoldbackRelease({
      grossPayoutCents: 100_000,
      dayOfCampaign: 15,
      directNoShowRate: 0.18,
    });
    expect(day15HighNoShow.holdbackLocked).toBe(true);
    expect(day15HighNoShow.releasedCents).toBe(0);

    const day15Released = computeAgencyHoldbackRelease({
      grossPayoutCents: 100_000,
      dayOfCampaign: 15,
      directNoShowRate: 0.15,
    });
    expect(day15Released).toEqual({
      holdbackLocked: false,
      immediatePayableCents: 100_000,
      heldBackCents: 0,
      releasedCents: 100_000,
    });

    // Phase-configurable CPA ceiling ($45.00 Q1-Q2 -> $25.00 Q5+)
    expect(DEFAULT_BANDIT_MAX_CPA_CENTS).toBe(4_500);
    expect(BANDIT_MAX_CPA_CENTS_BY_PHASE.q1_q2_calibration).toBe(4_500);
    expect(resolveBanditMaxCpaCents("q5_plus_steady")).toBe(2_500);

    const nycArmAt35Cpa = { ...baseArm, exposures: 150, verifiedT2Joins: 10, spentCents: 35_000 };
    expect(
      evaluateArmKillRules(nycArmAt35Cpa, { ...DEFAULT_BANDIT_POLICY, cpaPhase: "q1_q2_calibration" }).state,
    ).toBe("active");
    expect(
      evaluateArmKillRules(nycArmAt35Cpa, { ...DEFAULT_BANDIT_POLICY, cpaPhase: "q5_plus_steady" }).state,
    ).toBe("auto_killed");

    // Fail-closed numeric hygiene on NaN / Infinity / negative metrics
    expect(
      evaluateArmKillRules({ ...baseArm, targetCpaCents: -100, exposures: 50 }).killReason,
    ).toBe("invalid_bandit_metrics");
    expect(
      evaluateArmKillRules(baseArm, { ...DEFAULT_BANDIT_POLICY, hardStopRateKill: Number.NaN }).killReason,
    ).toBe("invalid_bandit_metrics");
    const nanObs = recordBanditObservation(
      baseArm,
      { exposures: 10, verifiedT2Joins: Number.NaN, outcomeMaturityDays: Number.POSITIVE_INFINITY },
      new Date(baseMs + 15 * 86_400_000).toISOString(),
    );
    expect(Number.isFinite(nanObs.alpha)).toBe(true);
    expect(nanObs.verifiedT2Joins).toBe(0);
    expect(
      computeAgencyHoldbackRelease({
        grossPayoutCents: 100_000,
        dayOfCampaign: 15,
        directNoShowRate: Number.NaN,
      }).holdbackLocked,
    ).toBe(true);
    expect(
      computeAgencyHoldbackRelease({
        grossPayoutCents: Number.NaN,
        dayOfCampaign: 15,
        directNoShowRate: 0.2,
      }).immediatePayableCents,
    ).toBe(0);
    expect(wilsonLowerConfidenceBound(10, 50, Number.NaN)).toBe(0);

    const clock = new SimClock(baseMs + 30 * 86_400_000);
    const nanBilateral = new AntiFraudEngine({ clock }).evaluateClaim({
      campaignId: "camp-nan",
      personKey: "person-nan",
      workerId: null,
      taskId: null,
      vestingTier: 2,
      amountCents: 500,
      phoneLineType: "postpaid",
      priorLifetimeCents: 0,
      annualWorkerCents: 0,
      hasW9: false,
      bilateralOrganicInteractionCount: Number.NaN,
      verifiedIrlEventAttendance: false,
      createdAtIso: new Date(baseMs).toISOString(),
    });
    expect(nanBilateral.allowed).toBe(false);
    expect(nanBilateral.payableCents).toBe(0);
    expect(nanBilateral.reasons).toContain("insufficient_bilateral_organic_interactions");
  });
});
