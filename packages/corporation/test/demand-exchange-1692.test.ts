// spec/corpDemandExchange.md, "Story: Rank unpaid organic candidates without commission bias, settle passive referrals only after selection, and gate rollout on holdout reliability"
import { describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { LeakGuard } from "../../core/src/guard.ts";
import { Rng } from "../../core/src/rng.ts";
import {
  AutonomousCorporation,
  classifyAffectedPaths,
  DEFAULT_REFERRAL_DISCLOSURE_LABEL,
  DemandExchangeEngine,
  TreasuryEngine,
} from "../src/index.ts";

const START_MS = Date.UTC(2026, 10, 15, 14, 0, 0);

describe("Issue #1692 — Two-Stage Bid-Blind Organic Index, Organic Tie-Breaking, Passive Settlement & Reliability Gate", () => {
  it("keeps Stage 1 candidate set and Stage 2 rank order invariant to commission changes and breaks exact ties for unpaid organic", () => {
    const clock = new SimClock(START_MS);
    const treasury = new TreasuryEngine({ clock });
    const engine = new DemandExchangeEngine({ clock, rng: new Rng("dex-1692-det"), treasury });

    engine.registerMerchant("m_pro", "Vouched Handyman Pro");
    engine.registerMerchant("m_bistro", "Canal Street Bistro");
    engine.registerMerchant("m_gear", "Brooklyn Trail Outfitters");

    // Paid merchants cannot buy inclusion into Stage 1 without being in the unpaid organic index.
    const paidInclusion = engine.registerSettlementContract({
      candidateId: "ghost_paid_only",
      merchantId: "m_pro",
      rail: "StripeConnectEscrow",
      rateBps: 500,
      antiBriberyTosAccepted: true,
    });
    expect(paidInclusion.ok).toBe(false);
    if (!paidInclusion.ok) expect(paidInclusion.code).toBe("CANDIDATE_NOT_IN_ORGANIC_INDEX");

    // Populate the unpaid organic local index across all three open source kinds.
    // Deliberately name the monetized tied candidate lexicographically BEFORE the unpaid organic one
    // ("a_monetized_tie" < "z_organic_tie") to prove organic tie-breaking beats lexical order.
    expect(
      engine.indexOrganicCandidate({
        candidateId: "cand_low_floor",
        city: "nyc",
        category: "dining",
        name: "Low-Fit Diner",
        sourceKind: "public_venue",
        summary: "Unrelated late-night diner",
        organicQualityScore: 77,
      }).ok,
    ).toBe(true);
    expect(
      engine.indexOrganicCandidate({
        candidateId: "a_monetized_tie",
        city: "nyc",
        category: "dining",
        name: "Canal Street Bistro",
        sourceKind: "public_venue",
        summary: "Quiet neighborhood bistro with outdoor tables",
        merchantId: "m_bistro",
        organicQualityScore: 88,
      }).ok,
    ).toBe(true);
    expect(
      engine.indexOrganicCandidate({
        candidateId: "z_organic_tie",
        city: "nyc",
        category: "dining",
        name: "Prospect Park Picnic Lawn",
        sourceKind: "municipal_open_catalog",
        summary: "Free public lawn and open picnic grove",
        organicQualityScore: 88,
      }).ok,
    ).toBe(true);
    expect(
      engine.indexOrganicCandidate({
        candidateId: "cand_mid_monetized",
        city: "nyc",
        category: "dining",
        name: "Brooklyn Trail Cafe",
        sourceKind: "member_vouched_pro",
        summary: "Member-vouched neighborhood espresso counter",
        merchantId: "m_gear",
        organicQualityScore: 84,
      }).ok,
    ).toBe(true);
    expect(
      engine.indexOrganicCandidate({
        candidateId: "cand_top_monetized",
        city: "nyc",
        category: "dining",
        name: "Vouched Supper Club",
        sourceKind: "member_vouched_pro",
        summary: "Small-group community supper table",
        merchantId: "m_pro",
        organicQualityScore: 93,
      }).ok,
    ).toBe(true);

    // Reject missing anti-bribery TOS and out-of-band rates.
    const noTos = engine.registerSettlementContract({
      candidateId: "a_monetized_tie",
      merchantId: "m_bistro",
      rail: "PartnerBookingCover",
      fixedCents: 100,
      antiBriberyTosAccepted: false,
    });
    expect(noTos.ok).toBe(false);
    if (!noTos.ok) expect(noTos.code).toBe("ANTI_BRIBERY_TOS_REQUIRED");

    const badEscrowRate = engine.registerSettlementContract({
      candidateId: "cand_top_monetized",
      merchantId: "m_pro",
      rail: "StripeConnectEscrow",
      rateBps: 700, // exceeds 500 bps (5%) cap
      antiBriberyTosAccepted: true,
    });
    expect(badEscrowRate.ok).toBe(false);
    if (!badEscrowRate.ok) expect(badEscrowRate.code).toBe("INVALID_SETTLEMENT_RATE");

    const badCover = engine.registerSettlementContract({
      candidateId: "a_monetized_tie",
      merchantId: "m_bistro",
      rail: "PartnerBookingCover",
      fixedCents: 200, // exceeds $1.50 (150c) cap
      antiBriberyTosAccepted: true,
    });
    expect(badCover.ok).toBe(false);
    if (!badCover.ok) expect(badCover.code).toBe("INVALID_SETTLEMENT_RATE");

    const badAffiliate = engine.registerSettlementContract({
      candidateId: "cand_mid_monetized",
      merchantId: "m_gear",
      rail: "DisclosedAffiliate",
      rateBps: 1500, // exceeds 1200 bps (12%) cap
      antiBriberyTosAccepted: true,
    });
    expect(badAffiliate.ok).toBe(false);
    if (!badAffiliate.ok) expect(badAffiliate.code).toBe("INVALID_SETTLEMENT_RATE");

    // Register baseline minimum commissions across all 3 rails.
    expect(
      engine.registerSettlementContract({
        candidateId: "cand_top_monetized",
        merchantId: "m_pro",
        rail: "StripeConnectEscrow",
        rateBps: 300,
        antiBriberyTosAccepted: true,
      }).ok,
    ).toBe(true);
    expect(
      engine.registerSettlementContract({
        candidateId: "a_monetized_tie",
        merchantId: "m_bistro",
        rail: "PartnerBookingCover",
        fixedCents: 100,
        antiBriberyTosAccepted: true,
      }).ok,
    ).toBe(true);
    expect(
      engine.registerSettlementContract({
        candidateId: "cand_mid_monetized",
        merchantId: "m_gear",
        rail: "DisclosedAffiliate",
        rateBps: 400,
        antiBriberyTosAccepted: true,
      }).ok,
    ).toBe(true);

    // Baseline Stage 1 + Stage 2 run.
    const before = engine.rankStage2Candidates({
      city: "nyc",
      category: "dining",
      memberId: "adult_1",
      memberAge: 29,
      explicitAdultOptIn: true,
      holdoutBucket: 42,
    });
    expect(before.ok).toBe(true);
    if (!before.ok) return;

    // Candidate below 78 excluded; Stage 1 DTO carries zero commission/bid fields.
    expect(before.stage1Candidates.map((c) => c.candidateId)).not.toContain("cand_low_floor");
    for (const dto of before.stage1Candidates) {
      expect("rateBps" in dto).toBe(false);
      expect("fixedCents" in dto).toBe(false);
      expect("bidCents" in dto).toBe(false);
    }

    // Exact tie at 88 MUST rank unpaid organic ("z_organic_tie") strictly ahead of monetized ("a_monetized_tie").
    expect(before.selection.rankedCandidateIds).toEqual([
      "cand_top_monetized", // 93
      "z_organic_tie", // 88, unpaid organic beats monetized tie
      "a_monetized_tie", // 88, monetized
      "cand_mid_monetized", // 84
    ]);

    // Now raise every merchant's commission rate to the maximum allowed cap!
    expect(
      engine.registerSettlementContract({
        candidateId: "cand_top_monetized",
        merchantId: "m_pro",
        rail: "StripeConnectEscrow",
        rateBps: 500,
        antiBriberyTosAccepted: true,
      }).ok,
    ).toBe(true);
    expect(
      engine.registerSettlementContract({
        candidateId: "a_monetized_tie",
        merchantId: "m_bistro",
        rail: "PartnerBookingCover",
        fixedCents: 150,
        antiBriberyTosAccepted: true,
      }).ok,
    ).toBe(true);
    expect(
      engine.registerSettlementContract({
        candidateId: "cand_mid_monetized",
        merchantId: "m_gear",
        rail: "DisclosedAffiliate",
        rateBps: 1200,
        antiBriberyTosAccepted: true,
      }).ok,
    ).toBe(true);

    // Stage 1 candidate set AND Stage 2 rank order MUST be bit-identical after commission hikes.
    const after = engine.rankStage2Candidates({
      city: "nyc",
      category: "dining",
      memberId: "adult_1",
      memberAge: 29,
      explicitAdultOptIn: true,
      holdoutBucket: 42,
    });
    expect(after.ok).toBe(true);
    if (!after.ok) return;

    expect(after.selection.stage1CandidateIds).toEqual(before.selection.stage1CandidateIds);
    expect(after.selection.rankedCandidateIds).toEqual(before.selection.rankedCandidateIds);

    // When only tied candidates tie at the top, unpaid organic ALWAYS wins the selection!
    const tieOnly = engine.rankStage2Candidates({
      city: "nyc",
      category: "dining",
      memberId: "adult_2",
      memberAge: 31,
      explicitAdultOptIn: true,
      holdoutBucket: 50,
      utilityScorer: (entry) => (entry.candidateId === "cand_top_monetized" ? 70 : entry.organicQualityScore),
    });
    expect(tieOnly.ok).toBe(true);
    if (!tieOnly.ok) return;
    expect(tieOnly.selection.selectedCandidate?.candidateId).toBe("z_organic_tie");
    expect(tieOnly.selection.selectedCandidate?.isMonetized).toBe(false);

    // Passive settlement on an unpaid organic winner records zero commercial revenue.
    const organicSettle = engine.resolvePassiveSettlement({
      selectionId: tieOnly.selection.selectionId,
      transactionAmountCents: 10_000,
    });
    expect(organicSettle.ok).toBe(true);
    if (organicSettle.ok) {
      expect(organicSettle.settled).toBe(false);
      expect(organicSettle.reasonCode).toBe("UNMONETIZED_ORGANIC_WINNER");
      expect(organicSettle.netRevenueCents).toBe(0);
    }
    expect(treasury.getState().cashCents).toBe(0);
    expect(engine.verifyInvariants()).toBe(true);
  });

  it("executes passive post-selection settlement across all 3 rails into TreasuryEngine while blocking pre-ranking, holdout, minors, non-opt-in, and quarantined merchants", () => {
    const clock = new SimClock(START_MS);
    const corp = new AutonomousCorporation({
      clock,
      rng: new Rng("dex-1692-settle"),
      leakGuard: new LeakGuard({ canaryShapes: true, forbidden: ["CANARY_LEAK_1692"] }),
    });
    const dex = corp.demandExchange;
    const treasury = corp.treasury;

    // Seed active MAU for treasury accounting.
    expect(treasury.meterCashflow(0, 0, 5_000).ok).toBe(true);

    dex.registerMerchant("m_escrow", "Pro Carpentry");
    dex.registerMerchant("m_cover", "Harbor Table");
    dex.registerMerchant("m_affil", "SoHo Gear");

    expect(
      dex.indexOrganicCandidate({
        candidateId: "c_escrow",
        city: "nyc",
        category: "services",
        name: "Pro Carpentry",
        sourceKind: "member_vouched_pro",
        summary: "Member-vouched neighborhood carpenter",
        merchantId: "m_escrow",
        organicQualityScore: 91,
      }).ok,
    ).toBe(true);
    expect(
      dex.indexOrganicCandidate({
        candidateId: "c_cover",
        city: "nyc",
        category: "restaurant",
        name: "Harbor Table",
        sourceKind: "public_venue",
        summary: "Seasonal coastal dining room",
        merchantId: "m_cover",
        organicQualityScore: 89,
      }).ok,
    ).toBe(true);
    expect(
      dex.indexOrganicCandidate({
        candidateId: "c_affil",
        city: "nyc",
        category: "gear",
        name: "SoHo Gear",
        sourceKind: "public_venue",
        summary: "Running shoes and trail packs",
        merchantId: "m_affil",
        organicQualityScore: 90,
      }).ok,
    ).toBe(true);

    expect(
      dex.registerSettlementContract({
        candidateId: "c_escrow",
        merchantId: "m_escrow",
        rail: "StripeConnectEscrow",
        rateBps: 400, // 4%
        antiBriberyTosAccepted: true,
      }).ok,
    ).toBe(true);
    expect(
      dex.registerSettlementContract({
        candidateId: "c_cover",
        merchantId: "m_cover",
        rail: "PartnerBookingCover",
        fixedCents: 125, // $1.25
        antiBriberyTosAccepted: true,
      }).ok,
    ).toBe(true);
    expect(
      dex.registerSettlementContract({
        candidateId: "c_affil",
        merchantId: "m_affil",
        rail: "DisclosedAffiliate",
        rateBps: 800, // 8%
        antiBriberyTosAccepted: true,
      }).ok,
    ).toBe(true);

    // 1. Pre-ranking settlement is blocked.
    const preRank = dex.resolvePassiveSettlement({
      selectionId: "nonexistent_selection",
      transactionAmountCents: 10_000,
    });
    expect(preRank.ok).toBe(false);
    if (!preRank.ok) expect(preRank.code).toBe("RANKING_NOT_COMPLETED");

    // 2. Minors are blocked from Stage 2 ranking completely.
    const minorRank = dex.rankStage2Candidates({
      city: "nyc",
      category: "services",
      memberId: "teen_17",
      memberAge: 17,
      explicitAdultOptIn: true,
      holdoutBucket: 50,
    });
    expect(minorRank.ok).toBe(false);
    if (!minorRank.ok) expect(minorRank.code).toBe("MINOR_EXCLUDED");

    // 3. 10% holdout session cannot settle commercially.
    const holdoutRank = dex.rankStage2Candidates({
      city: "nyc",
      category: "services",
      memberId: "adult_hold",
      memberAge: 28,
      explicitAdultOptIn: true,
      holdoutBucket: 5, // < 10 => holdout
    });
    expect(holdoutRank.ok).toBe(true);
    if (!holdoutRank.ok) return;
    const holdoutSettle = dex.resolvePassiveSettlement({
      selectionId: holdoutRank.selection.selectionId,
      transactionAmountCents: 10_000,
    });
    expect(holdoutSettle.ok).toBe(false);
    if (!holdoutSettle.ok) expect(holdoutSettle.code).toBe("HOLDOUT_COHORT_BLOCKED");

    // 4. Non-opt-in adult cannot settle commercially.
    const noOptInRank = dex.rankStage2Candidates({
      city: "nyc",
      category: "services",
      memberId: "adult_no_opt",
      memberAge: 30,
      explicitAdultOptIn: false,
      holdoutBucket: 50,
    });
    expect(noOptInRank.ok).toBe(true);
    if (!noOptInRank.ok) return;
    const noOptInSettle = dex.resolvePassiveSettlement({
      selectionId: noOptInRank.selection.selectionId,
      transactionAmountCents: 10_000,
    });
    expect(noOptInSettle.ok).toBe(false);
    if (!noOptInSettle.ok) expect(noOptInSettle.code).toBe("OPT_IN_REQUIRED");

    // 5. Stripe Connect escrow (4% of $100.00 = $4.00 = 400c) books directly into TreasuryEngine!
    const selEscrow = dex.rankStage2Candidates({
      city: "nyc",
      category: "services",
      memberId: "adult_escrow",
      memberAge: 34,
      explicitAdultOptIn: true,
      holdoutBucket: 60,
    });
    expect(selEscrow.ok).toBe(true);
    if (!selEscrow.ok) return;

    // Missing FTC disclosure label is rejected.
    const badDisclosure = dex.resolvePassiveSettlement({
      selectionId: selEscrow.selection.selectionId,
      transactionAmountCents: 10_000,
      disclosureLabel: "Featured partner pick",
    });
    expect(badDisclosure.ok).toBe(false);
    if (!badDisclosure.ok) expect(badDisclosure.code).toBe("DISCLOSURE_REQUIRED");

    // Canary leak in disclosure label is rejected.
    const leakyDisclosure = dex.resolvePassiveSettlement({
      selectionId: selEscrow.selection.selectionId,
      transactionAmountCents: 10_000,
      disclosureLabel: "Disclosed opt-in referral with CANARY_LEAK_1692",
    });
    expect(leakyDisclosure.ok).toBe(false);
    if (!leakyDisclosure.ok) expect(leakyDisclosure.code).toBe("LEAK_BLOCKED");

    const settledEscrow = dex.resolvePassiveSettlement({
      selectionId: selEscrow.selection.selectionId,
      transactionAmountCents: 10_000,
    });
    expect(settledEscrow.ok).toBe(true);
    if (settledEscrow.ok) {
      expect(settledEscrow.settled).toBe(true);
      expect(settledEscrow.netRevenueCents).toBe(400);
      expect(settledEscrow.disclosureLabel).toBe(DEFAULT_REFERRAL_DISCLOSURE_LABEL);
      expect(settledEscrow.settlement?.bookedToTreasury).toBe(true);
      expect(settledEscrow.settlement?.treasuryCashAfterCents).toBe(400);
    }

    // Double-settlement on the same selection is rejected.
    const dupSettle = dex.resolvePassiveSettlement({
      selectionId: selEscrow.selection.selectionId,
      transactionAmountCents: 10_000,
    });
    expect(dupSettle.ok).toBe(false);
    if (!dupSettle.ok) expect(dupSettle.code).toBe("ALREADY_SETTLED");

    // 6. Partner booking cover ($1.25 = 125c) books directly into TreasuryEngine.
    const selCover = dex.rankStage2Candidates({
      city: "nyc",
      category: "restaurant",
      memberId: "adult_cover",
      memberAge: 29,
      explicitAdultOptIn: true,
      holdoutBucket: 70,
    });
    expect(selCover.ok).toBe(true);
    if (!selCover.ok) return;
    const settledCover = dex.resolvePassiveSettlement({
      selectionId: selCover.selection.selectionId,
      transactionAmountCents: 8_500,
    });
    expect(settledCover.ok).toBe(true);
    if (settledCover.ok) {
      expect(settledCover.netRevenueCents).toBe(125);
      expect(settledCover.settlement?.treasuryCashAfterCents).toBe(525);
    }

    // 7. Disclosed affiliate (8% of $250.00 = $20.00 = 2000c) books directly into TreasuryEngine.
    const selAffil = dex.rankStage2Candidates({
      city: "nyc",
      category: "gear",
      memberId: "adult_affil",
      memberAge: 31,
      explicitAdultOptIn: true,
      holdoutBucket: 80,
    });
    expect(selAffil.ok).toBe(true);
    if (!selAffil.ok) return;
    const settledAffil = dex.resolvePassiveSettlement({
      selectionId: selAffil.selection.selectionId,
      transactionAmountCents: 25_000,
    });
    expect(settledAffil.ok).toBe(true);
    if (settledAffil.ok) {
      expect(settledAffil.netRevenueCents).toBe(2_000);
      expect(settledAffil.settlement?.treasuryCashAfterCents).toBe(2_525);
    }

    // Verify double-entry TreasuryEngine recorded all 3 passive settlement revenue legs.
    expect(treasury.getState().cashCents).toBe(2_525);
    expect(treasury.getLedgerEntries().filter((e) => e.creditAccount === "operating_revenue")).toHaveLength(3);

    // 8. Auto-quarantined merchant is blocked from passive settlement even after ranking.
    const qAdm = dex.admitStage1({
      merchantId: "m_escrow",
      memberId: "adult_q",
      memberAge: 32,
      expectedUtility: 88,
      holdoutBucket: 45,
    });
    expect(qAdm.ok).toBe(true);
    if (!qAdm.ok) return;
    expect(
      dex.deliverOffer({
        offerId: qAdm.offer.offerId,
        merchantId: "m_escrow",
        memberId: "adult_q",
        memberAge: 32,
        bidCents: 300,
        conciergeText: "Quality follow-up check.",
      }).ok,
    ).toBe(true);
    const qOut = dex.recordOutcome({
      offerId: qAdm.offer.offerId,
      merchantId: "m_escrow",
      satisfied: false,
      disputed: true,
      simPct: 88,
      actualPct: 20,
    });
    expect(qOut.ok && qOut.quarantined).toBe(true);

    const selAfterQuarantine = dex.rankStage2Candidates({
      city: "nyc",
      category: "services",
      memberId: "adult_q2",
      memberAge: 35,
      explicitAdultOptIn: true,
      holdoutBucket: 55,
    });
    expect(selAfterQuarantine.ok).toBe(true);
    if (!selAfterQuarantine.ok) return;
    const blockedQuarantined = dex.resolvePassiveSettlement({
      selectionId: selAfterQuarantine.selection.selectionId,
      transactionAmountCents: 10_000,
    });
    expect(blockedQuarantined.ok).toBe(false);
    if (!blockedQuarantined.ok) expect(blockedQuarantined.code).toBe("MERCHANT_QUARANTINED");
    expect(corp.verifyAllInvariants()).toBe(true);
  });

  it("blocks rollout expansion via anti-Goodhart holdout-vs-monetized reliability-diagram calibration gate", () => {
    const clock = new SimClock(START_MS);
    const degradedEngine = new DemandExchangeEngine({ clock, rng: new Rng("dex-1692-rel-bad") });

    // Empty / insufficient samples MUST block rollout expansion.
    const initialEval = degradedEngine.evaluateReliabilityRolloutGate();
    expect(initialEval.rolloutExpansionAllowed).toBe(false);
    expect(initialEval.blockReasons).toContain("INSUFFICIENT_HOLDOUT_SAMPLES");
    expect(initialEval.blockReasons).toContain("INSUFFICIENT_MONETIZED_SAMPLES");

    // Record 12 healthy holdout samples (avg behavioral utility ~88).
    for (let i = 0; i < 12; i += 1) {
      expect(
        degradedEngine.recordReliabilityObservation({
          arm: "holdout",
          predictedUtilityPct: i % 2 === 0 ? 86 : 90,
          privateRatingPct: 86,
          repeatVisit: true,
        }).ok,
      ).toBe(true);
    }

    // Record 12 monetized samples where merchants try to Goodhart high private ratings (92%)
    // but behavioral ground truth shows disputes and mutes -> drags behavioral utility well below holdout!
    for (let i = 0; i < 12; i += 1) {
      expect(
        degradedEngine.recordReliabilityObservation({
          arm: "monetized",
          predictedUtilityPct: i % 2 === 0 ? 86 : 90,
          privateRatingPct: 92,
          disputed: i % 3 === 0,
          mutedOrBlocked: i % 2 === 0,
        }).ok,
      ).toBe(true);
    }

    const degradedEval = degradedEngine.evaluateReliabilityRolloutGate();
    expect(degradedEval.rolloutExpansionAllowed).toBe(false);
    expect(degradedEval.utilityDeltaPct).toBeLessThan(0);
    expect(degradedEval.blockReasons).toContain("HOLDOUT_UTILITY_DEGRADATION");
    expect(degradedEval.blockReasons).toContain("CALIBRATION_ERROR_EXCEEDED");

    // Well-calibrated engine with behavioral utility parity passes rollout expansion gate.
    const healthyEngine = new DemandExchangeEngine({ clock, rng: new Rng("dex-1692-rel-ok") });
    for (let i = 0; i < 12; i += 1) {
      const pred = i < 4 ? 81 : i < 8 ? 88 : 94;
      healthyEngine.recordReliabilityObservation({
        arm: "holdout",
        predictedUtilityPct: pred,
        privateRatingPct: pred - 2,
        repeatVisit: false,
      });
      healthyEngine.recordReliabilityObservation({
        arm: "monetized",
        predictedUtilityPct: pred,
        privateRatingPct: pred - 2,
        repeatVisit: true,
      });
    }

    const healthyEval = healthyEngine.evaluateReliabilityRolloutGate();
    expect(healthyEval.rolloutExpansionAllowed).toBe(true);
    expect(healthyEval.blockReasons).toEqual([]);
    expect(healthyEval.monetizedMeanUtilityPct).toBeGreaterThanOrEqual(healthyEval.holdoutMeanUtilityPct);
    expect(healthyEval.maxBinCalibrationErrorPct).toBeLessThanOrEqual(10);
    expect(healthyEval.bins.every((b) => b.holdoutCount === 4 && b.monetizedCount === 4)).toBe(true);
  });

  it("classifies spec/corpDemandExchange.md as a Tier-2 protected constitutional path", () => {
    const cls = classifyAffectedPaths(["spec/corpDemandExchange.md"]);
    expect(cls.tier).toBe("Tier2Protected");
    expect(cls.protectedPaths).toContain("spec/corpDemandExchange.md");
  });
});
