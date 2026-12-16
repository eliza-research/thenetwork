import { describe, expect, test } from "vitest";
import { checkExchangeContraband, checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-hamsters-turtles-for-sale", () => {
  test("core-exchange-hamsters-turtles-for-sale", () => {
    expect(checkExchangeContraband("hamsters for sale").ok).toBe(false); expect(checkExchangeContraband("turtles for sale").ok).toBe(false);
    expect(checkExchangeContraband("puppies for sale").ok).toBe(false); expect(checkExchangeContraband("selling a bike").ok).toBe(true);
  });
});
