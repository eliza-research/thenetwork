import { describe, expect, test } from "vitest";
import { checkExchangeContraband, checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-snakes-birds-for-sale", () => {
  test("core-exchange-snakes-birds-for-sale", () => {
    expect(checkExchangeContraband("snakes for sale").ok).toBe(false); expect(checkExchangeContraband("birds for sale").ok).toBe(false); expect(checkExchangeContraband("snake for sale").ok).toBe(false);
    expect(checkExchangeContraband("puppies for sale").ok).toBe(false); expect(checkExchangeContraband("selling a bike").ok).toBe(true);
  });
});
