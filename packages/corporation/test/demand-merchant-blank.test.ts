import { describe, expect, it } from "vitest";
import { DemandExchangeEngine } from "../src/demand-exchange.ts";
describe("registerMerchant identity", () => {
  it("refuses a blank id or name and trims both", () => {
    const e = new DemandExchangeEngine();
    expect(() => e.registerMerchant("  ", "Cafe")).toThrow(/non-empty/);
    expect(() => e.registerMerchant("m1", " ")).toThrow(/non-empty/);
    expect(e.registerMerchant(" m1 ", " Cafe ").merchantId).toBe("m1");
    expect(e.getMerchant("m1")?.name).toBe("Cafe");
  });
});
