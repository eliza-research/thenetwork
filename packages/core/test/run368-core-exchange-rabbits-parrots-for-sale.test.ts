import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-exchange-rabbits-parrots-for-sale", () => {
  test("core-exchange-rabbits-parrots-for-sale", () => {
    expect(checkExchangeContraband("rabbits for sale").ok).toBe(false); expect(checkExchangeContraband("parrots for sale").ok).toBe(false); expect(checkExchangeContraband("hamsters for sale").ok).toBe(false);
    expect(checkExchangeContraband("puppies for sale").ok).toBe(false); expect(checkExchangeContraband("selling a bike").ok).toBe(true);
  });
});
