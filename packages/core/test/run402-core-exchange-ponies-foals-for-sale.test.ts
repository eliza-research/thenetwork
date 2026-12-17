import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-exchange-ponies-foals-for-sale", () => {
  test("core-exchange-ponies-foals-for-sale", () => {
    expect(checkExchangeContraband("ponies for sale").ok).toBe(false); expect(checkExchangeContraband("foal for sale").reasons).toContain("live_animal_sale"); expect(checkExchangeContraband("selling a foal").ok).toBe(false); expect(checkExchangeContraband("selling ponies").ok).toBe(false);
    expect(checkExchangeContraband("puppies for sale").ok).toBe(false); expect(checkExchangeContraband("ponies at the park").ok).toBe(true); expect(checkExchangeContraband("selling a foal costume").ok).toBe(true); expect(checkExchangeContraband("selling a bike").ok).toBe(true);
  });
});
