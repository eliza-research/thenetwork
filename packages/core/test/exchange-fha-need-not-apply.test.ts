import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("FHA need-not-apply phrasing", () => {
  test("a protected class told it need not apply is a violation, like the no/not forms", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["1BR Brooklyn, Black tenants need not apply", "fha_race_or_national_origin"],
      ["1BR Brooklyn, immigrants need not apply", "fha_race_or_national_origin"],
      ["1BR Brooklyn, Muslim applicants needn't apply", "fha_religion"],
      ["1BR Brooklyn, families need not apply", "fha_familial_status"],
      ["1BR Brooklyn, disabled tenants need not apply", "fha_disability_or_service_animal"],
      ["1BR Brooklyn, wheelchair users need not apply", "fha_disability_or_service_animal"],
      ["1BR Brooklyn, voucher holders need not apply", "fha_source_of_income"],
      ["1BR Brooklyn, section 8 tenants need not apply", "fha_source_of_income"],
      ["1BR Brooklyn, women need not apply", "fha_gender_non_shared_living"],
      ["1BR Brooklyn, ESA owners need not apply", "fha_disability_or_service_animal"],
      ["1BR Brooklyn, service animals need not apply", "fha_disability_or_service_animal"],
      ["1BR Brooklyn, CityFHEPS applicants need not apply", "fha_source_of_income"],
      ["1BR Brooklyn, HRA tenants need not apply", "fha_source_of_income"],
      ["1BR Brooklyn, pregnant applicants need not apply", "fha_familial_status"],
      ["1BR Brooklyn, men needn't apply", "fha_gender_non_shared_living"],
      ["1BR Brooklyn, families need not apply for this unit", "fha_familial_status"],
      ["1BR Brooklyn, voucher holders need not apply here", "fha_source_of_income"],
      ["1BR Brooklyn, pregnant applicants need not apply to this listing", "fha_familial_status"],
    ];
    for (const [text, violation] of cases) {
      const result = checkFhaCompliance(text, "housing_apt");
      expect(result.ok, text).toBe(false);
      expect(result.violations, text).toContain(violation);
    }
  });

  test("unprotected need-not-apply lines stay clean", () => {
    const clean = [
      "1BR Brooklyn, smokers need not apply",
      "1BR Brooklyn, no experience needed and all are welcome to apply",
      "1BR Brooklyn, families and voucher holders are welcome to apply",
      // Transitive "apply <object>" is not an application exclusion.
      "1BR Brooklyn, women need not apply makeup to attend the open house",
      "1BR Brooklyn, families need not apply sunscreen before the tour",
      "1BR Brooklyn, disabled tenants need not apply in person, online applications welcome",
    ];
    for (const text of clean) {
      expect(checkFhaCompliance(text, "housing_apt").ok, text).toBe(true);
    }
  });
});
