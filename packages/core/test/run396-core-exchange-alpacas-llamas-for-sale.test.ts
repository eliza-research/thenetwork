import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-exchange-alpacas-llamas-for-sale", () => {
  test("core-exchange-alpacas-llamas-for-sale", () => {
    expect(checkExchangeContraband("alpacas for sale").ok).toBe(false); expect(checkExchangeContraband("llama for sale").reasons).toContain("live_animal_sale"); expect(checkExchangeContraband("selling a llama").ok).toBe(false); expect(checkExchangeContraband("selling alpacas").ok).toBe(false);
    expect(checkExchangeContraband("puppies for sale").ok).toBe(false); expect(checkExchangeContraband("alpacas at the park").ok).toBe(true); expect(checkExchangeContraband("selling a llama costume").ok).toBe(true); expect(checkExchangeContraband("selling a bike").ok).toBe(true);
  });
});
