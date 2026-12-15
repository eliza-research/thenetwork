import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-exchange-vape-prescription-contraband", () => {
  test("core-exchange-vape-prescription-contraband", () => {
    { expect(checkExchangeContraband("vape cartridges, barely used").ok).toBe(false); expect(checkExchangeContraband("prescription pills, extra from my refill").ok).toBe(false); expect(checkExchangeContraband("pepper spray for sale").ok).toBe(false); expect(checkExchangeContraband("nicotine pods").ok).toBe(false); }
    { expect(checkExchangeContraband("selling a bike, barely used").ok).toBe(true); expect(checkExchangeContraband("prescription glasses case").ok).toBe(true); }
  });
});
