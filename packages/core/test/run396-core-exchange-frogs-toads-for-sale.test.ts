import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-exchange-frogs-toads-for-sale", () => {
  test("core-exchange-frogs-toads-for-sale", () => {
    expect(checkExchangeContraband("frogs for sale").ok).toBe(false); expect(checkExchangeContraband("toad for sale").reasons).toContain("live_animal_sale"); expect(checkExchangeContraband("selling a toad").ok).toBe(false); expect(checkExchangeContraband("selling frogs").ok).toBe(false);
    expect(checkExchangeContraband("puppies for sale").ok).toBe(false); expect(checkExchangeContraband("frogs at the park").ok).toBe(true); expect(checkExchangeContraband("selling a toad costume").ok).toBe(true); expect(checkExchangeContraband("selling a bike").ok).toBe(true);
  });
});
