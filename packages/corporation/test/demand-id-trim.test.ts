import { describe, expect, test } from "vitest";
import { DemandExchangeEngine } from "../src/demand-exchange.ts";
describe("DemandExchangeEngine id trimming", () => {
  test("merchant and offer ids match across padding", () => {
    const engine = new DemandExchangeEngine();
    expect(engine.registerMerchant(" m1 ", "Cafe").merchantId).toBe("m1");
    expect(engine.registerMerchant("m1", "Cafe").merchantId).toBe("m1");
    expect(engine.listMerchants()).toHaveLength(1);
    const admitted = engine.admitStage1({
      offerId: " off1 ", merchantId: " m1 ", memberId: "mem_a", memberAge: 27,
      expectedUtility: 84, holdoutBucket: 25,
    });
    expect(admitted.ok).toBe(true);
    expect(engine.getOffer("off1")?.offerId).toBe("off1");
    expect(engine.listOffers(" m1 ")).toHaveLength(1);
    const dup = engine.admitStage1({
      offerId: "off1", merchantId: "m1", memberId: "mem_b", memberAge: 28,
      expectedUtility: 84, holdoutBucket: 25,
    });
    expect(dup.ok).toBe(false);
  });
});
