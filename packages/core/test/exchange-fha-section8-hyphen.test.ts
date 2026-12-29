import { describe, expect, it } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("checkFhaCompliance source-of-income spellings", () => {
  it("refuses a hyphenated Section-8 exclusion like the spaced form", () => {
    expect(checkFhaCompliance("1BR Brooklyn, no Section 8 vouchers", "housing_apt").violations).toContain("fha_source_of_income");
    expect(checkFhaCompliance("1BR Brooklyn, no Section-8", "housing_apt").violations).toContain("fha_source_of_income");
    expect(checkFhaCompliance("1BR Brooklyn, Section-8 not accepted", "housing_apt").violations).toContain("fha_source_of_income");
  });

  it("refuses the program name in full", () => {
    expect(checkFhaCompliance("Sunny 2BR, no housing choice vouchers", "housing_apt").violations).toContain("fha_source_of_income");
  });

  it("keeps a welcoming listing clean", () => {
    expect(checkFhaCompliance("Sunny 2BR, vouchers accepted, Section-8 welcome", "housing_apt").ok).toBe(true);
  });
});
