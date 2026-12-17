import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-exchange-sugar-gliders-axolotls-for-sale", () => {
  test("core-exchange-sugar-gliders-axolotls-for-sale", () => {
    expect(checkExchangeContraband("sugar gliders for sale").ok).toBe(false); expect(checkExchangeContraband("axolotls for sale").reasons).toContain("live_animal_sale");
    expect(checkExchangeContraband("puppies for sale").ok).toBe(false); expect(checkExchangeContraband("sugar gliders at the park").ok).toBe(true); expect(checkExchangeContraband("selling a bike").ok).toBe(true);
    expect(checkExchangeContraband("sugar glider for sale").ok).toBe(false); expect(checkExchangeContraband("axolotl for sale").ok).toBe(false); expect(checkExchangeContraband("sugar  gliders for sale").ok).toBe(false); expect(checkExchangeContraband("selling an axolotl").ok).toBe(false); expect(checkExchangeContraband("selling a sugar glider").ok).toBe(false); expect(checkExchangeContraband("selling a sugar glider costume").ok).toBe(true);
  });
});
