import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-exchange-venmo-paypal-deposit-hold", () => {
  test("core-exchange-venmo-paypal-deposit-hold", () => {
    expect(checkExchangeContraband("venmo deposit to hold").ok).toBe(false); expect(checkExchangeContraband("paypal deposit to hold").ok).toBe(false);
    expect(checkExchangeContraband("zelle deposit to hold").ok).toBe(false); expect(checkExchangeContraband("selling a bike").ok).toBe(true);
  });
});
