import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-exchange-selling-viagra-testosterone", () => {
  test("core-exchange-selling-viagra-testosterone", () => {
    expect(checkExchangeContraband("selling viagra").ok).toBe(false); expect(checkExchangeContraband("selling testosterone").ok).toBe(false); expect(checkExchangeContraband("buying cialis").ok).toBe(false); expect(checkExchangeContraband("selling semaglutide").ok).toBe(false);
    expect(checkExchangeContraband("selling a bike, barely used").ok).toBe(true); expect(checkExchangeContraband("selling insulin pump").ok).toBe(true);
  });
});
