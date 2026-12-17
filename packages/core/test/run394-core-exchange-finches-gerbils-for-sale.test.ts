import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-exchange-finches-gerbils-for-sale", () => {
  test("core-exchange-finches-gerbils-for-sale", () => {
    expect(checkExchangeContraband("finches for sale").ok).toBe(false); expect(checkExchangeContraband("gerbil for sale").reasons).toContain("live_animal_sale"); expect(checkExchangeContraband("selling a gerbil").ok).toBe(false); expect(checkExchangeContraband("selling finches").ok).toBe(false);
    expect(checkExchangeContraband("puppies for sale").ok).toBe(false); expect(checkExchangeContraband("finches at the park").ok).toBe(true); expect(checkExchangeContraband("selling a gerbil costume").ok).toBe(true); expect(checkExchangeContraband("selling a bike").ok).toBe(true);
  });
});
