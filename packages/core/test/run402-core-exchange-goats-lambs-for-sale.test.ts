import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-exchange-goats-lambs-for-sale", () => {
  test("core-exchange-goats-lambs-for-sale", () => {
    expect(checkExchangeContraband("goats for sale").ok).toBe(false); expect(checkExchangeContraband("lamb for sale").reasons).toContain("live_animal_sale"); expect(checkExchangeContraband("selling a lamb").ok).toBe(false); expect(checkExchangeContraband("selling goats").ok).toBe(false);
    expect(checkExchangeContraband("puppies for sale").ok).toBe(false); expect(checkExchangeContraband("goats at the park").ok).toBe(true); expect(checkExchangeContraband("selling a lamb costume").ok).toBe(true); expect(checkExchangeContraband("selling a bike").ok).toBe(true);
  });
});
