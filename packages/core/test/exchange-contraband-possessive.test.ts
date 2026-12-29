import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("exchange contraband possessive sale forms", () => {
  test("a determiner between the sale verb and the contraband screens like the bare form", () => {
    expect(checkExchangeContraband("Selling my weed in Williamsburg").reasons).toContain("controlled_substances");
    expect(checkExchangeContraband("Buying some cannabis this weekend").reasons).toContain("controlled_substances");
    expect(checkExchangeContraband("Sell my pills, cheap").reasons).toContain("controlled_substances");
    expect(checkExchangeContraband("Selling my ozempic pens").reasons).toContain("prescription_medical");
    expect(checkExchangeContraband("Sell my insulin, unopened").reasons).toContain("prescription_medical");
    expect(checkExchangeContraband("Buying my antibiotics without a script").reasons).toContain("prescription_medical");
    expect(checkExchangeContraband("Selling my THC-free CBD balm").ok).toBe(true);
  });

  test("ordinary possessive sales stay clean", () => {
    expect(checkExchangeContraband("Selling my bike and some furniture").ok).toBe(true);
    expect(checkExchangeContraband("Selling my insulin pump, like new").ok).toBe(true);
    expect(checkExchangeContraband("Buying some groceries for the house").ok).toBe(true);
    expect(checkExchangeContraband("Selling my weed whacker").ok).toBe(true);
    expect(checkExchangeContraband("Selling the weed trimmer").ok).toBe(true);
    expect(checkExchangeContraband("Buying some weed barrier").ok).toBe(true);
    expect(checkExchangeContraband("Selling my insulin cooler").ok).toBe(true);
    expect(checkExchangeContraband("Selling the prescription meds textbook").ok).toBe(true);
  });
});
