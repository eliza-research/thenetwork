import { describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { DemandExchangeEngine } from "../src/demand-exchange.ts";

const START_MS = Date.UTC(2026, 10, 1, 14, 0, 0);

describe("demand exchange holdout offer binding", () => {
  it("refuses cross-merchant and unknown explicit offerIds without routing another offer", () => {
    const engine = new DemandExchangeEngine({ clock: new SimClock(START_MS) });
    engine.registerMerchant("merch_a", "Merchant A");
    engine.registerMerchant("merch_b", "Merchant B");

    const offA = engine.admitStage1({
      offerId: "off_a1",
      merchantId: "merch_a",
      memberId: "mem_a",
      memberAge: 30,
      expectedUtility: 90,
      holdoutBucket: 3,
      autoRouteHoldout: false,
    });
    const offB = engine.admitStage1({
      offerId: "off_b1",
      merchantId: "merch_b",
      memberId: "mem_b",
      memberAge: 30,
      expectedUtility: 90,
      holdoutBucket: 4,
      autoRouteHoldout: false,
    });
    if (!offA.ok) throw new Error(offA.code);
    if (!offB.ok) throw new Error(offB.code);

    const cross = engine.routeHoldoutOrganicOnly("merch_a", "off_b1");
    expect(cross.ok).toBe(false);
    if (!cross.ok) expect(cross.code).toBe("OFFER_MERCHANT_MISMATCH");
    expect(engine.getOffer("off_b1")?.status).toBe("stage1_admitted");
    expect(engine.getMerchant("merch_b")?.holdoutRoutedCount).toBe(0);
    expect(engine.getMerchant("merch_b")?.state.holdoutSkippedCount).toBe(0);

    const unknownMerchant = engine.routeHoldoutOrganicOnly("merch_missing", "off_b1");
    expect(unknownMerchant.ok).toBe(false);
    if (!unknownMerchant.ok) expect(unknownMerchant.code).toBe("MERCHANT_NOT_FOUND");
    expect(engine.getOffer("off_b1")?.status).toBe("stage1_admitted");
    expect(engine.getMerchant("merch_b")?.holdoutRoutedCount).toBe(0);

    for (const badOfferId of ["off_missing", ""]) {
      const missing = engine.routeHoldoutOrganicOnly("merch_a", badOfferId);
      expect(missing.ok).toBe(false);
      if (!missing.ok) expect(missing.code).toBe("OFFER_NOT_FOUND");
    }
    expect(engine.getOffer("off_a1")?.status).toBe("stage1_admitted");
    expect(engine.getMerchant("merch_a")?.holdoutRoutedCount).toBe(0);

    const routedA = engine.routeHoldoutOrganicOnly("merch_a", "off_a1");
    expect(routedA.ok).toBe(true);
    if (routedA.ok) {
      expect(routedA.offer?.offerId).toBe("off_a1");
      expect(routedA.offer?.status).toBe("holdout_organic_only");
      expect(routedA.merchant.merchantId).toBe("merch_a");
    }

    const routedB = engine.routeHoldoutOrganicOnly("off_b1");
    expect(routedB.ok).toBe(true);
    if (routedB.ok) {
      expect(routedB.offer?.offerId).toBe("off_b1");
      expect(routedB.offer?.status).toBe("holdout_organic_only");
      expect(routedB.merchant.merchantId).toBe("merch_b");
    }
    expect(engine.verifyInvariants()).toBe(true);
  });
});
