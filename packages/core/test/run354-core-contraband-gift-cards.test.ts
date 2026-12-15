import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-contraband-gift-cards", () => {
  test("core-contraband-gift-cards", () => {
    { expect(checkExchangeContraband("pay with gift cards only").ok).toBe(false); expect(checkExchangeContraband("paying with gift card").ok).toBe(false); }
    { expect(checkExchangeContraband("gift card payment").ok).toBe(false); expect(checkExchangeContraband("a gift card for your birthday").ok).toBe(true); }
  });
});
