import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-exchange-selling-semaglutide-tirzepatide", () => {
  test("core-exchange-selling-semaglutide-tirzepatide", () => {
    expect(checkExchangeContraband("selling semaglutide").ok).toBe(false); expect(checkExchangeContraband("selling tirzepatide").ok).toBe(false); expect(checkExchangeContraband("buying mounjaro").ok).toBe(false);
    expect(checkExchangeContraband("selling ozempic").ok).toBe(false); expect(checkExchangeContraband("selling a bike").ok).toBe(true);
  });
});
