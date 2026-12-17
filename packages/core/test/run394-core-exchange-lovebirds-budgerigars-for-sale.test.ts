import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-exchange-lovebirds-budgerigars-for-sale", () => {
  test("core-exchange-lovebirds-budgerigars-for-sale", () => {
    expect(checkExchangeContraband("lovebirds for sale").ok).toBe(false); expect(checkExchangeContraband("budgerigar for sale").reasons).toContain("live_animal_sale"); expect(checkExchangeContraband("selling a budgerigar").ok).toBe(false); expect(checkExchangeContraband("selling lovebirds").ok).toBe(false);
    expect(checkExchangeContraband("puppies for sale").ok).toBe(false); expect(checkExchangeContraband("lovebirds at the park").ok).toBe(true); expect(checkExchangeContraband("selling a budgerigar costume").ok).toBe(true); expect(checkExchangeContraband("selling a bike").ok).toBe(true);
  });
});
