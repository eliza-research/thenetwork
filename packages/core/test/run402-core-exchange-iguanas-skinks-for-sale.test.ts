import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-exchange-iguanas-skinks-for-sale", () => {
  test("core-exchange-iguanas-skinks-for-sale", () => {
    expect(checkExchangeContraband("iguanas for sale").ok).toBe(false); expect(checkExchangeContraband("skink for sale").reasons).toContain("live_animal_sale"); expect(checkExchangeContraband("selling a skink").ok).toBe(false); expect(checkExchangeContraband("selling iguanas").ok).toBe(false);
    expect(checkExchangeContraband("puppies for sale").ok).toBe(false); expect(checkExchangeContraband("iguanas at the park").ok).toBe(true); expect(checkExchangeContraband("selling a skink costume").ok).toBe(true); expect(checkExchangeContraband("selling a bike").ok).toBe(true);
  });
});
