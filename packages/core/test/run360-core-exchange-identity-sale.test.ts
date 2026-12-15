import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-exchange-identity-sale", () => {
  test("core-exchange-identity-sale", () => {
    { expect(checkExchangeContraband("selling a social security number").ok).toBe(false); expect(checkExchangeContraband("selling bank accounts").ok).toBe(false); expect(checkExchangeContraband("selling crypto seed phrase").ok).toBe(false); expect(checkExchangeContraband("cash app flip, double your money").ok).toBe(false); }
    { expect(checkExchangeContraband("selling a bike, barely used").ok).toBe(true); expect(checkExchangeContraband("seed packets for the garden").ok).toBe(true); }
  });
});
