import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-exchange-dogs-cats-for-sale", () => {
  test("core-exchange-dogs-cats-for-sale", () => {
    expect(checkExchangeContraband("dogs for sale").ok).toBe(false); expect(checkExchangeContraband("cats for sale").ok).toBe(false);
    expect(checkExchangeContraband("puppies for sale").ok).toBe(false); expect(checkExchangeContraband("hot dogs for sale").ok).toBe(true); expect(checkExchangeContraband("selling a bike").ok).toBe(true);
  });
});
