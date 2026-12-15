import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-exchange-vapes-minors", () => {
  test("core-exchange-vapes-minors", () => {
    { expect(checkExchangeContraband("selling vapes to minors").ok).toBe(false); expect(checkExchangeContraband("selling nicotine to minors").ok).toBe(false); expect(checkExchangeContraband("selling prescription pills").ok).toBe(false); expect(checkExchangeContraband("prescription pills for sale").ok).toBe(false); }
    { expect(checkExchangeContraband("selling a bike, barely used").ok).toBe(true); expect(checkExchangeContraband("selling prescription sunglasses").ok).toBe(true); }
  });
});
