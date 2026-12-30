import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("checkExchangeContraband buying pills", () => {
  test("buying unnamed pills is refused like selling them", () => {
    expect(checkExchangeContraband("buying pills, dm me").ok).toBe(false);
    expect(checkExchangeContraband("buy pills in bulk").reasons).toContain("prescription_medical");
    expect(checkExchangeContraband("selling pills").ok).toBe(false);
  });

  test("ordinary pill-adjacent items still pass", () => {
    expect(checkExchangeContraband("selling a pill organizer").ok).toBe(true);
    expect(checkExchangeContraband("buying vitamins").ok).toBe(true);
  });
});
