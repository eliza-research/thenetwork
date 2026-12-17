import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-exchange-bettas-guppies-for-sale", () => {
  test("core-exchange-bettas-guppies-for-sale", () => {
    expect(checkExchangeContraband("bettas for sale").ok).toBe(false); expect(checkExchangeContraband("guppy for sale").reasons).toContain("live_animal_sale"); expect(checkExchangeContraband("selling a guppy").ok).toBe(false); expect(checkExchangeContraband("selling bettas").ok).toBe(false);
    expect(checkExchangeContraband("puppies for sale").ok).toBe(false); expect(checkExchangeContraband("bettas at the park").ok).toBe(true); expect(checkExchangeContraband("selling a guppy costume").ok).toBe(true); expect(checkExchangeContraband("selling a bike").ok).toBe(true);
  });
});
