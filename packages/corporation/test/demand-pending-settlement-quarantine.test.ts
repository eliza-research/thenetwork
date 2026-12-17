import { describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { DemandExchangeEngine } from "../src/demand-exchange.ts";

const START_MS = Date.UTC(2026, 10, 1, 14, 0, 0);

function admitAndDeliver(engine: DemandExchangeEngine, offerId: string, memberId: string) {
  const admitted = engine.admitStage1({
    offerId,
    merchantId: "merch_1",
    memberId,
    memberAge: 30,
    expectedUtility: 90,
    holdoutBucket: 50,
  });
  if (!admitted.ok) throw new Error(`admit ${offerId}: ${admitted.code}`);
  const delivered = engine.deliverOffer({
    offerId,
    merchantId: "merch_1",
    memberId,
    memberAge: 30,
    bidCents: 100,
    conciergeText: "A local option you may like.",
  });
  if (!delivered.ok) throw new Error(`deliver ${offerId}: ${delivered.code}`);
}

function record(engine: DemandExchangeEngine, offerId: string, satisfied: boolean) {
  const res = engine.recordOutcome({
    offerId,
    merchantId: "merch_1",
    satisfied,
    disputed: false,
    simPct: 80,
    actualPct: satisfied ? 80 : 40,
  });
  if (!res.ok) throw new Error(`record ${offerId}: ${res.code}`);
  return res;
}

describe("demand exchange pending settlements", () => {
  it("replays every already-rated settlement even when quarantine starts mid-drain", () => {
    const engine = new DemandExchangeEngine({ clock: new SimClock(START_MS) });
    engine.registerMerchant("merch_1", "Merchant One");

    // Three satisfied primary cycles: merchant aggregate is 3 delivered / 3 rated / 3 satisfied.
    for (let i = 1; i <= 3; i += 1) {
      admitAndDeliver(engine, `prior_${i}`, `member_prior_${i}`);
      record(engine, `prior_${i}`, true);
    }

    // One primary offer plus two concurrent offers. The concurrent outcomes are
    // recorded first, so they wait in the pending-settlement queue.
    admitAndDeliver(engine, "primary", "member_primary");
    admitAndDeliver(engine, "concurrent_bad", "member_bad");
    admitAndDeliver(engine, "concurrent_good", "member_good");
    record(engine, "concurrent_bad", false);
    record(engine, "concurrent_good", true);

    // Recording the primary outcome frees the single-slot merchant state and
    // drains the queue. Replaying concurrent_bad drops satisfaction to
    // 3/5 = 60% (< 75%), which quarantines the merchant mid-drain.
    // concurrent_good was already delivered and rated before that, so its
    // settlement must still land in the merchant aggregate.
    record(engine, "primary", false);

    const merchant = engine.getMerchant("merch_1")!;
    expect(merchant.calibrationSamples).toHaveLength(6);
    expect(merchant.state.merchantStatus).toBe("MerchantQuarantined");
    expect(merchant.state.deliveredCount).toBe(6);
    expect(merchant.state.ratedCount).toBe(6);
    expect(merchant.state.satisfiedCount).toBe(4);
    expect(merchant.state.disputedCount).toBe(0);
    expect(engine.verifyInvariants()).toBe(true);

    // Quarantine still blocks new admissions.
    const blocked = engine.admitStage1({
      merchantId: "merch_1",
      memberId: "member_late",
      memberAge: 30,
      expectedUtility: 90,
      holdoutBucket: 50,
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.code).toBe("MERCHANT_QUARANTINED");
  });
});
