import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-exchange-sugar-gliders-axolotls-for-sale", () => {
  test("core-exchange-sugar-gliders-axolotls-for-sale", () => {
    expect(checkExchangeContraband("sugar gliders for sale").ok).toBe(false); expect(checkExchangeContraband("axolotls for sale").reasons).toContain("live_animal_sale");
    expect(checkExchangeContraband("puppies for sale").ok).toBe(false); expect(checkExchangeContraband("sugar gliders at the park").ok).toBe(true); expect(checkExchangeContraband("selling a bike").ok).toBe(true);
  });
});
