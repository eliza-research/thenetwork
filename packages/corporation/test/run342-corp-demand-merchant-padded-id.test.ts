import { describe, expect, test } from "vitest";
import { DemandExchangeEngine } from "../src/demand-exchange.ts";

describe("corp-demand-merchant-padded-id", () => {
  test("corp-demand-merchant-padded-id", () => {
    const engine = new DemandExchangeEngine();
    const rec = engine.registerMerchant(" m1 ", " Acme ");
    expect(rec.merchantId).toBe("m1");
    expect(rec.name).toBe("Acme");
    expect(engine.getMerchant("m1")?.name).toBe("Acme");
    expect(engine.getMerchant(" m1 ")?.name).toBe("Acme");
    expect(engine.listOffers(" m1 ")).toEqual([]);
    expect(() => engine.registerMerchant("  ", "Blank")).toThrow("merchantId");
  });
});
