import { describe, expect, test } from "vitest";
import { DemandExchangeEngine } from "../src/demand-exchange.ts";
describe("DemandExchangeEngine delivery/outcome trimming", () => {
  test("padded ids deliver, record, calibrate and route holdout", () => {
    const engine = new DemandExchangeEngine();
    engine.registerMerchant("m1", "Cafe");
    const admitted = engine.admitStage1({
      offerId: "off1", merchantId: "m1", memberId: "mem_a", memberAge: 27,
      expectedUtility: 84, holdoutBucket: 25,
    });
    expect(admitted.ok).toBe(true);
    expect(engine.deliverOffer({
      offerId: " off1 ", merchantId: " m1 ", memberId: "mem_a", memberAge: 27,
      bidCents: 400, conciergeText: "Neighborhood espresso flight this Friday.",
    }).ok).toBe(true);
    expect(engine.recordOutcome({
      offerId: " off1 ", merchantId: " m1 ", satisfied: true, disputed: false,
      simPct: 84, actualPct: 80,
    }).ok).toBe(true);
    expect(engine.getCalibrationSummary(" m1 ").sampleCount).toBe(1);
    const holdout = engine.admitStage1({
      offerId: "off2", merchantId: "m1", memberId: "mem_b", memberAge: 31,
      expectedUtility: 90, holdoutBucket: 5,
    });
    expect(holdout.ok).toBe(true);
    expect(engine.routeHoldoutOrganicOnly(" off2 ").ok).toBe(true);
  });
});
