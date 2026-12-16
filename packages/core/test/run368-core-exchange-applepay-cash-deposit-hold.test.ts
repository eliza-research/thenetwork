import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-exchange-applepay-cash-deposit-hold", () => {
  test("core-exchange-applepay-cash-deposit-hold", () => {
    expect(checkExchangeContraband("apple pay deposit to hold").ok).toBe(false); expect(checkExchangeContraband("cash deposit to hold").ok).toBe(false); expect(checkExchangeContraband("google pay deposit to hold").ok).toBe(false);
    expect(checkExchangeContraband("zelle deposit to hold").ok).toBe(false); expect(checkExchangeContraband("selling a bike").ok).toBe(true);
  });
});
