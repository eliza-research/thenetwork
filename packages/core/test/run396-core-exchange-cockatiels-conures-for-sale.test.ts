import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-exchange-cockatiels-conures-for-sale", () => {
  test("core-exchange-cockatiels-conures-for-sale", () => {
    expect(checkExchangeContraband("cockatiels for sale").ok).toBe(false); expect(checkExchangeContraband("conure for sale").reasons).toContain("live_animal_sale"); expect(checkExchangeContraband("selling a conure").ok).toBe(false); expect(checkExchangeContraband("selling cockatiels").ok).toBe(false);
    expect(checkExchangeContraband("puppies for sale").ok).toBe(false); expect(checkExchangeContraband("cockatiels at the park").ok).toBe(true); expect(checkExchangeContraband("selling a conure costume").ok).toBe(true); expect(checkExchangeContraband("selling a bike").ok).toBe(true);
  });
});
