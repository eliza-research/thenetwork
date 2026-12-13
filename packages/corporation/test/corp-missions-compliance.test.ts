// spec/corpMissions.md, "Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps"
// spec/corpMissions.md, "Retention vesting unlocks cash payout across D7, D14, and D30 tiers after outcome verification, W-9 clearance, and NYLL 191-d SLA"

import { describe, expect, it } from "vitest";
import { DAY, SimClock } from "../../core/src/clock.ts";
import { Rng } from "../../core/src/rng.ts";
import {
  MissionsEngine,
  TreasuryEngine,
  agencyHoldbackCents,
  agencyInitialPayCents,
  isCaliforniaCity,
  photoOnlyPayoutCents,
} from "../src/index.ts";

const START_MS = Date.UTC(2026, 10, 1, 14, 0, 0);

describe("Issue #1690: Real-world growth missions outcome-only, tax, SLA, CA AB 5, and agency holdback compliance", () => {
  it("rejects photo-only placement bounties with $0 cash payout at both campaign and proof boundaries", () => {
    const clock = new SimClock(START_MS);
    const engine = new MissionsEngine({ clock, rng: new Rng("photo-only") });

    expect(photoOnlyPayoutCents(2_500)).toBe(0);

    const badCamp = engine.createCampaign({
      title: "Bar Coaster Photo Drop",
      city: "nyc",
      kind: "photo_only",
      tier1PayoutCents: 0,
    });
    expect(badCamp.ok).toBe(false);
    if (!badCamp.ok) {
      expect(badCamp.code).toBe("PHOTO_ONLY_ZERO_PAYOUT");
      expect(badCamp.payoutCents).toBe(0);
    }

    const camp = engine.createCampaign({
      title: "Verified NYC IRL Check-In Mission",
      city: "nyc",
      tier1PayoutCents: 0,
      tier2D7Cents: 1_500,
    });
    expect(camp.ok).toBe(true);
    if (!camp.ok) return;

    const photoProof = engine.submitProof({
      campaignId: camp.campaign.campaignId,
      promoterId: "promo_photo",
      promoterAge: 28,
      phoneNumber: "+12125550111",
      ftcDisclosed: true,
      sentimentConditioned: false,
      proofKind: "ProofPhotoOnly",
      qrCode: "QR-PH-1",
      nonce: "N-PH-1",
      mediaHash: "MH-PH-1",
      missionRewardCents: 2_000,
    });
    expect(photoProof.ok).toBe(false);
    if (!photoProof.ok) {
      expect(photoProof.code).toBe("PHOTO_ONLY_ZERO_PAYOUT");
      expect(photoProof.payoutCents).toBe(0);
    }
    expect(engine.getPromoterState("promo_photo").paidCents).toBe(0);
    expect(engine.getPromoterState("promo_photo").photoOnlyCashCents).toBe(0);
    expect(engine.verifyInvariants()).toBe(true);
  });

  it("enforces T2 IRL check-in verification and T3 cleared-invoice + DTMF callback settlement within NYLL § 191-d SLA", () => {
    const clock = new SimClock(START_MS);
    const engine = new MissionsEngine({ clock, rng: new Rng("t2-t3") });
    const treasury = new TreasuryEngine({ clock });
    treasury.meterCashflow(200_000, 10_000, 500);

    const camp = engine.createCampaign({
      title: "NYC B2B & IRL Outcome Mission",
      city: "nyc",
      tier1PayoutCents: 0,
      tier2D7Cents: 1_000,
      tier3D14Cents: 2_000,
      tier4D30Cents: 0,
    });
    expect(camp.ok).toBe(true);
    if (!camp.ok) return;

    // 1) T2 IRL check-in requires irlCheckInVerified === true
    const t2Sub = engine.submitProof({
      campaignId: camp.campaign.campaignId,
      promoterId: "promo_irl",
      promoterAge: 29,
      phoneNumber: "+12125550112",
      ftcDisclosed: true,
      sentimentConditioned: false,
      proofKind: "ProofIrlCheckIn",
      qrCode: "QR-IRL-1",
      nonce: "N-IRL-1",
      mediaHash: "MH-IRL-1",
      missionRewardCents: 1_500,
    });
    expect(t2Sub.ok).toBe(true);
    if (!t2Sub.ok) return;

    clock.advance(7 * DAY);
    const missingCheckIn = engine.vestProof(t2Sub.proof.proofId, {
      retainedActive: true,
      irlCheckInVerified: false,
    });
    expect(missingCheckIn.ok).toBe(false);
    if (!missingCheckIn.ok) expect(missingCheckIn.code).toBe("IRL_CHECKIN_REQUIRED");

    const okT2 = engine.vestProof(t2Sub.proof.proofId, {
      retainedActive: true,
      irlCheckInVerified: true,
    });
    expect(okT2.ok).toBe(true);

    clock.advance(5 * DAY); // 5d <= 15d NYLL § 191-d SLA
    const paidT2 = engine.releasePayout(t2Sub.proof.proofId, { treasury, promoterAge: 29 });
    expect(paidT2.ok).toBe(true);
    if (paidT2.ok) {
      expect(paidT2.paidCents).toBe(1_500);
      expect(paidT2.daysSinceVested).toBe(5);
      expect(paidT2.nyllSlaMet).toBe(true);
    }

    // 2) T3 Cleared Stripe invoice + DTMF callback verification
    const t3Sub = engine.submitProof({
      campaignId: camp.campaign.campaignId,
      promoterId: "promo_b2b",
      promoterAge: 34,
      phoneNumber: "+12125550113",
      ftcDisclosed: true,
      sentimentConditioned: false,
      proofKind: "ProofClearedInvoiceDtmf",
      qrCode: "QR-B2B-1",
      nonce: "N-B2B-1",
      mediaHash: "MH-B2B-1",
      missionRewardCents: 25_000,
    });
    expect(t3Sub.ok).toBe(true);
    if (!t3Sub.ok) return;

    clock.advance(7 * DAY);
    // Missing cleared invoice blocked
    const noInvoice = engine.vestProof(t3Sub.proof.proofId, {
      retainedActive: true,
      invoiceCleared: false,
      dtmfCallbackVerified: true,
    });
    expect(noInvoice.ok).toBe(false);
    if (!noInvoice.ok) expect(noInvoice.code).toBe("CLEARED_INVOICE_REQUIRED");

    // Missing DTMF callback blocked
    const noDtmf = engine.vestProof(t3Sub.proof.proofId, {
      retainedActive: true,
      invoiceCleared: true,
      dtmfCallbackVerified: false,
    });
    expect(noDtmf.ok).toBe(false);
    if (!noDtmf.ok) expect(noDtmf.code).toBe("DTMF_CALLBACK_REQUIRED");

    // Both verified at D7 -> vests to D7, but payout still requires T3 (D14+)
    const vestD7 = engine.vestProof(t3Sub.proof.proofId, {
      retainedActive: true,
      invoiceCleared: true,
      dtmfCallbackVerified: true,
      stripeInvoiceId: "in_123456",
      dtmfCallbackCode: "DTMF-8841",
    });
    expect(vestD7.ok).toBe(true);
    const earlyPay = engine.releasePayout(t3Sub.proof.proofId);
    expect(earlyPay.ok).toBe(false);
    if (!earlyPay.ok) expect(earlyPay.code).toBe("T3_VESTING_REQUIRED");

    // Advance to D14 -> vests to Tier3D14Retained and settles within NYLL § 191-d SLA
    clock.advance(7 * DAY);
    const vestD14 = engine.vestProof(t3Sub.proof.proofId, { retainedActive: true });
    expect(vestD14.ok).toBe(true);
    if (vestD14.ok) expect(vestD14.tier).toBe("Tier3D14Retained");

    const paidT3 = engine.releasePayout(t3Sub.proof.proofId, { treasury, promoterAge: 34 });
    expect(paidT3.ok).toBe(true);
    if (paidT3.ok) {
      expect(paidT3.paidCents).toBe(25_000);
      expect(paidT3.nyllSlaMet).toBe(true);
    }
    expect(engine.verifyInvariants()).toBe(true);
  });

  it("holds payouts >= $500 YTD until W-9 is on file and rejects NYLL § 191-d > 15-day SLA breaches", () => {
    const clock = new SimClock(START_MS);
    const engine = new MissionsEngine({ clock, rng: new Rng("w9-nyll") });

    const camp = engine.createCampaign({
      title: "High-Value B2B Referral Mission",
      city: "nyc",
      tier1PayoutCents: 0,
    });
    expect(camp.ok).toBe(true);
    if (!camp.ok) return;

    // Promoter reaches $500 YTD (50,000c) without W-9 on file -> held
    const subW9 = engine.submitProof({
      campaignId: camp.campaign.campaignId,
      promoterId: "promo_w9",
      promoterAge: 31,
      phoneNumber: "+12125550114",
      ftcDisclosed: true,
      sentimentConditioned: false,
      proofKind: "ProofIrlCheckIn",
      qrCode: "QR-W9-1",
      nonce: "N-W9-1",
      mediaHash: "MH-W9-1",
      missionRewardCents: 50_000,
    });
    expect(subW9.ok).toBe(true);
    if (!subW9.ok) return;

    clock.advance(7 * DAY);
    expect(engine.vestProof(subW9.proof.proofId, { retainedActive: true, irlCheckInVerified: true }).ok).toBe(true);

    const held = engine.releasePayout(subW9.proof.proofId);
    expect(held.ok).toBe(false);
    if (!held.ok) {
      expect(held.code).toBe("W9_REQUIRED_HOLD");
      expect(held.payoutCents).toBe(0);
    }

    // Record W-9 on file -> payout releases cleanly within SLA
    engine.recordW9OnFile("promo_w9");
    expect(engine.hasW9OnFile("promo_w9")).toBe(true);
    const released = engine.releasePayout(subW9.proof.proofId);
    expect(released.ok).toBe(true);
    if (released.ok) {
      expect(released.paidCents).toBe(50_000);
      expect(released.w9Required).toBe(true);
    }

    // NYLL § 191-d SLA breach (> 15 days elapsed since vesting)
    const subSla = engine.submitProof({
      campaignId: camp.campaign.campaignId,
      promoterId: "promo_sla",
      promoterAge: 30,
      phoneNumber: "+12125550115",
      ftcDisclosed: true,
      sentimentConditioned: false,
      proofKind: "ProofIrlCheckIn",
      qrCode: "QR-SLA-1",
      nonce: "N-SLA-1",
      mediaHash: "MH-SLA-1",
      missionRewardCents: 2_000,
    });
    expect(subSla.ok).toBe(true);
    if (!subSla.ok) return;

    clock.advance(7 * DAY);
    expect(engine.vestProof(subSla.proof.proofId, { retainedActive: true, irlCheckInVerified: true }).ok).toBe(true);

    // Advance 16 days after vesting -> NYLL § 191-d SLA breached
    clock.advance(16 * DAY);
    const slaBreach = engine.releasePayout(subSla.proof.proofId);
    expect(slaBreach.ok).toBe(false);
    if (!slaBreach.ok) {
      expect(slaBreach.code).toBe("NYLL_191D_SLA_BREACH");
      expect(slaBreach.payoutCents).toBe(0);
    }
    expect(engine.verifyInvariants()).toBe(true);
  });

  it("enforces CA AB 5 W-2 agency routing, blocks slop.cash rail, and settles 50% agency holdback at Day-15 retention", () => {
    const clock = new SimClock(START_MS);
    const engine = new MissionsEngine({ clock, rng: new Rng("ab5-holdback") });

    expect(isCaliforniaCity("sf")).toBe(true);
    expect(isCaliforniaCity("Los Angeles")).toBe(true);
    expect(isCaliforniaCity("nyc")).toBe(false);

    // slop.cash rail unconditionally blocked
    const slopCamp = engine.createCampaign({
      title: "Consumer Mission",
      city: "nyc",
      payoutRail: "SlopCashRail",
      tier1PayoutCents: 0,
    });
    expect(slopCamp.ok).toBe(false);
    if (!slopCamp.ok) expect(slopCamp.code).toBe("SLOP_CASH_FORBIDDEN");

    // California campaign without W-2 agency blocked
    const caUncompliant = engine.createCampaign({
      title: "SF Street Activators",
      city: "sf",
      w2AgencyRouted: false,
      tier1PayoutCents: 0,
    });
    expect(caUncompliant.ok).toBe(false);
    if (!caUncompliant.ok) expect(caUncompliant.code).toBe("CA_AB5_W2_AGENCY_REQUIRED");

    // California campaign WITH W-2 agency succeeds
    const caCompliant = engine.createCampaign({
      title: "SF Vetted W-2 Field Activators",
      city: "sf",
      w2AgencyRouted: true,
      tier1PayoutCents: 0,
    });
    expect(caCompliant.ok).toBe(true);

    // Agency activation: CA without W-2 agency blocked
    const badAgency = engine.registerAgencyActivation({
      agencyId: "ag_gig",
      city: "la",
      w2AgencyVerified: false,
      totalFeeCents: 400_000,
      scheduledAttendees: 100,
    });
    expect(badAgency.ok).toBe(false);
    if (!badAgency.ok) expect(badAgency.code).toBe("CA_AB5_W2_AGENCY_REQUIRED");

    // Agency activation: 50% upfront / 50% Day-15 holdback
    expect(agencyInitialPayCents(400_000)).toBe(200_000);
    expect(agencyHoldbackCents(400_000)).toBe(200_000);

    const goodAgency = engine.registerAgencyActivation({
      agencyId: "ag_w2_sf",
      city: "sf",
      w2AgencyVerified: true,
      totalFeeCents: 400_000,
      scheduledAttendees: 100,
    });
    expect(goodAgency.ok).toBe(true);
    if (!goodAgency.ok) return;
    expect(goodAgency.activation.initialPayCents).toBe(200_000);
    expect(goodAgency.activation.holdbackCents).toBe(200_000);
    expect(goodAgency.activation.holdbackStatus).toBe("held");

    // Day 14 -> too early
    clock.advance(14 * DAY);
    const earlyEval = engine.evaluateAgencyHoldback(goodAgency.activation.activationId, { noShowCount: 10 });
    expect(earlyEval.ok).toBe(false);
    if (!earlyEval.ok) expect(earlyEval.code).toBe("AGENCY_HOLDBACK_WINDOW_NOT_REACHED");

    // Day 15 with 12% no-show (<= 15%) -> releases 50% holdback
    clock.advance(1 * DAY);
    const released = engine.evaluateAgencyHoldback(goodAgency.activation.activationId, { noShowCount: 12 });
    expect(released.ok).toBe(true);
    if (released.ok) {
      expect(released.releasedHoldbackCents).toBe(200_000);
      expect(released.noShowRateBps).toBe(1_200);
      expect(released.activation.holdbackStatus).toBe("released");
    }

    // Separate agency with 20% no-show (> 15%) -> forfeits 50% holdback
    const flakyAgency = engine.registerAgencyActivation({
      agencyId: "ag_flaky_nyc",
      city: "nyc",
      w2AgencyVerified: true,
      totalFeeCents: 200_000,
      scheduledAttendees: 50,
    });
    expect(flakyAgency.ok).toBe(true);
    if (!flakyAgency.ok) return;

    clock.advance(15 * DAY);
    const forfeited = engine.evaluateAgencyHoldback(flakyAgency.activation.activationId, { noShowCount: 10 });
    expect(forfeited.ok).toBe(false);
    if (!forfeited.ok) {
      expect(forfeited.code).toBe("AGENCY_NO_SHOW_CEILING_EXCEEDED");
      expect(forfeited.payoutCents).toBe(0);
    }
    expect(engine.getAgencyActivation(flakyAgency.activation.activationId)?.holdbackStatus).toBe("forfeited");
    expect(engine.verifyInvariants()).toBe(true);
  });
});
