import { describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { DemandExchangeEngine } from "../src/demand-exchange.ts";

const START_MS = Date.UTC(2026, 10, 1, 14, 0, 0);

describe("demand exchange non-finite bid", () => {
  it("an Infinity bid is refused and does not poison cleared totals", () => {
    const engine = new DemandExchangeEngine({ clock: new SimClock(START_MS) });
    engine.registerMerchant("merch_1", "Merchant One");
    const admitted = engine.admitStage1({
      merchantId: "merch_1", memberId: "member_1", memberAge: 30,
      expectedUtility: 90, holdoutBucket: 50,
    });
    if (!admitted.ok) throw new Error(admitted.code);
    for (const bidCents of [Infinity, NaN]) {
      const res = engine.deliverOffer({
        offerId: admitted.offer.offerId, merchantId: "merch_1", memberId: "member_1",
        memberAge: 30, bidCents, conciergeText: "A local option you may like.",
      });
      expect(res.ok).toBe(false);
    }
    const good = engine.deliverOffer({
      offerId: admitted.offer.offerId, merchantId: "merch_1", memberId: "member_1",
      memberAge: 30, bidCents: 100, conciergeText: "A local option you may like.",
    });
    expect(good.ok).toBe(true);
    if (good.ok) {
      expect(good.clearedBidCents).toBe(100);
      expect(good.merchant.totalBidsClearedCents).toBe(100);
    }
  });
});
