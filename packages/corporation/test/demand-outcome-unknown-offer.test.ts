import { describe, expect, test } from "vitest";
import { DemandExchangeEngine } from "../src/demand-exchange.ts";

describe("recordOutcome with an unknown explicit offerId", () => {
  test("is refused like deliverOffer and records nothing; the real outcome still counts once", () => {
    const engine = new DemandExchangeEngine();
    engine.registerMerchant("m1", "Merchant One");
    const admitted = engine.admitStage1({ merchantId: "m1", memberId: "adult1", memberAge: 30, expectedUtility: 90, holdoutBucket: 50 });
    expect(admitted.ok).toBe(true);
    if (!admitted.ok) return;
    expect(engine.deliverOffer({
      offerId: admitted.offer.offerId, merchantId: "m1", memberId: "adult1", memberAge: 30,
      bidCents: 500, conciergeText: "Offer for you",
    }).ok).toBe(true);

    for (let i = 0; i < 3; i++) {
      const refused = engine.recordOutcome({
        offerId: "nonexistent_offer", merchantId: "m1",
        satisfied: false, disputed: true, simPct: 85, actualPct: 20,
      });
      expect(refused.ok).toBe(false);
      if (!refused.ok) expect(refused.code).toBe("OFFER_NOT_FOUND");
    }
    expect(engine.getCalibrationSummary("m1").sampleCount).toBe(0);
    expect(engine.getOffer(admitted.offer.offerId)?.status).toBe("delivered");

    const real = engine.recordOutcome({
      offerId: admitted.offer.offerId, merchantId: "m1",
      satisfied: true, disputed: false, simPct: 85, actualPct: 80,
    });
    expect(real.ok).toBe(true);
    expect(engine.getCalibrationSummary("m1").sampleCount).toBe(1);
  });
});
