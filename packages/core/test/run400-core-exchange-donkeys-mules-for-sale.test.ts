import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-exchange-donkeys-mules-for-sale", () => {
  test("core-exchange-donkeys-mules-for-sale", () => {
    expect(checkExchangeContraband("donkeys for sale").ok).toBe(false); expect(checkExchangeContraband("mule for sale").reasons).toContain("live_animal_sale"); expect(checkExchangeContraband("selling a mule").ok).toBe(false); expect(checkExchangeContraband("selling donkeys").ok).toBe(false);
    expect(checkExchangeContraband("puppies for sale").ok).toBe(false); expect(checkExchangeContraband("donkeys at the park").ok).toBe(true); expect(checkExchangeContraband("selling a mule costume").ok).toBe(true); expect(checkExchangeContraband("selling a bike").ok).toBe(true);
  });
});
