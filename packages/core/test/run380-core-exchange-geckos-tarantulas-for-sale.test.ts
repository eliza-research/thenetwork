import { describe, expect, test } from "vitest";
import { checkExchangeContraband, checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-geckos-tarantulas-for-sale", () => {
  test("core-exchange-geckos-tarantulas-for-sale", () => {
    expect(checkExchangeContraband("geckos for sale").ok).toBe(false); expect(checkExchangeContraband("tarantulas for sale").ok).toBe(false); expect(checkExchangeContraband("scorpion for sale").ok).toBe(false);
    expect(checkExchangeContraband("puppies for sale").ok).toBe(false); expect(checkExchangeContraband("selling a bike").ok).toBe(true);
  });
});
