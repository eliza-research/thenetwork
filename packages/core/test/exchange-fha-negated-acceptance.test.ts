import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("FHA negated-acceptance phrasing", () => {
  test("verb-first and auxiliary exclusions are violations, like the no/not forms", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["1BR Brooklyn, children are not allowed", "fha_familial_status"],
      ["1BR Brooklyn, families aren't welcome", "fha_familial_status"],
      ["1BR Brooklyn, we do not accept families", "fha_familial_status"],
      ["1BR Brooklyn, we don't allow kids", "fha_familial_status"],
      ["1BR Brooklyn, not accepting children", "fha_familial_status"],
      ["1BR Brooklyn, service animals are not allowed", "fha_disability_or_service_animal"],
      ["1BR Brooklyn, we do not allow service dogs", "fha_disability_or_service_animal"],
      ["1BR Brooklyn, we cannot accept disabled tenants", "fha_disability_or_service_animal"],
      ["1BR Brooklyn, vouchers are not accepted", "fha_source_of_income"],
      ["1BR Brooklyn, we do not accept section 8", "fha_source_of_income"],
      ["1BR Brooklyn, we don't accept housing vouchers", "fha_source_of_income"],
      ["1BR Brooklyn, we will not accept vouchers", "fha_source_of_income"],
      ["1BR Brooklyn, not accepting vouchers", "fha_source_of_income"],
      ["1BR Brooklyn, children will not be allowed", "fha_familial_status"],
      ["1BR Brooklyn, families are never welcome", "fha_familial_status"],
      ["1BR Brooklyn, service animals will not be permitted", "fha_disability_or_service_animal"],
      ["1BR Brooklyn, vouchers won't be accepted", "fha_source_of_income"],
      ["1BR Brooklyn, section 8 will never be accepted", "fha_source_of_income"],
    ];
    for (const [text, violation] of cases) {
      const result = checkFhaCompliance(text, "housing_apt");
      expect(result.ok, text).toBe(false);
      expect(result.violations, text).toContain(violation);
    }
  });

  test("welcoming and unrelated negations stay clean", () => {
    const clean = [
      "1BR Brooklyn, children are welcome, families are not charged extra",
      "1BR Brooklyn, we do not accept pets or cash",
      "1BR Brooklyn, service dogs are allowed and welcome",
      "1BR Brooklyn, vouchers accepted, section 8 welcome, we accept housing vouchers",
      "1BR Brooklyn, children will be welcome, vouchers will be accepted",
      "1BR Brooklyn, families are never charged extra",
    ];
    for (const text of clean) {
      expect(checkFhaCompliance(text, "housing_apt").ok, text).toBe(true);
    }
  });
});
