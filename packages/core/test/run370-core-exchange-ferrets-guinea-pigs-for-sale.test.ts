import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-exchange-ferrets-guinea-pigs-for-sale", () => {
  test("core-exchange-ferrets-guinea-pigs-for-sale", () => {
    expect(checkExchangeContraband("ferrets for sale").ok).toBe(false); expect(checkExchangeContraband("guinea pigs for sale").ok).toBe(false); expect(checkExchangeContraband("hedgehogs for sale").ok).toBe(false);
    expect(checkExchangeContraband("puppies for sale").ok).toBe(false); expect(checkExchangeContraband("selling a bike").ok).toBe(true);
  });
});
