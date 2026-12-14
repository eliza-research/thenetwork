import { describe, expect, test } from "vitest";
import { DemandExchangeEngine } from "../src/demand-exchange.ts";

describe("corp-demand-blank-merchant", () => {
  test("corp-demand-blank-merchant", () => {
    const engine = new DemandExchangeEngine();
    expect(() => engine.registerMerchant(" ", "Shop")).toThrow(); expect(() => engine.registerMerchant("m1", " ")).toThrow();
    expect(engine.registerMerchant(" m1 ", " Shop ").merchantId).toBe("m1"); expect(engine.getMerchant("m1")?.name).toBe("Shop");
  });
});
