import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("checkFhaCompliance housing assistance", () => {
  test("refusing housing or rental assistance is a source-of-income violation", () => {
    expect(checkFhaCompliance("1BR Brooklyn, no housing assistance", "housing_apt").violations)
      .toContain("fha_source_of_income");
    expect(checkFhaCompliance("Sunny 2BR, rental assistance not accepted", "housing_apt").violations)
      .toContain("fha_source_of_income");
    expect(checkFhaCompliance("1BR Brooklyn, no Section 8 vouchers", "housing_apt").violations)
      .toContain("fha_source_of_income");
  });

  test("welcoming housing assistance still passes", () => {
    expect(checkFhaCompliance("1BR Brooklyn, housing assistance welcome", "housing_apt").ok).toBe(true);
  });
});
