import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("FHA active-preference phrasing", () => {
  test("preference verbs naming a protected-class tenant are violations", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["prefer a white tenant", "fha_race_or_national_origin"],
      ["looking for a Christian tenant", "fha_religion"],
      ["want a Hispanic renter", "fha_race_or_national_origin"],
      ["seeking a Muslim subletter", "fha_religion"],
      ["prefer a female tenant", "fha_gender_non_shared_living"],
      ["prefer tenants without children", "fha_familial_status"],
      ["looking for a tenant without kids", "fha_familial_status"],
      ["prefer able-bodied tenants", "fha_disability_or_service_animal"],
      ["looking for a tenant without a service dog", "fha_disability_or_service_animal"],
      ["prefer tenants who don't use vouchers", "fha_source_of_income"],
      ["prefer a tenant without section 8", "fha_source_of_income"],
      ["prefer a tenant who is white", "fha_race_or_national_origin"],
      ["prefer tenants who are Christian", "fha_religion"],
      ["prefer a white, quiet tenant", "fha_race_or_national_origin"],
      ["prefer a quiet, Christian tenant", "fha_religion"],
      ["prefer a quiet and tidy, Christian tenant", "fha_religion"],
      ["prefer a quiet, tidy and clean, white tenant", "fha_race_or_national_origin"],
      ["prefer a Christian, quiet and tidy tenant", "fha_religion"],
      ["prefer a quiet and tidy, female tenant", "fha_gender_non_shared_living"],
      ["prefer a tenant without a disability", "fha_disability_or_service_animal"],
      ["prefer tenants who don't have kids", "fha_familial_status"],
      ["prefer a tenant who does not have children", "fha_familial_status"],
    ];
    for (const [text, violation] of cases) {
      const result = checkFhaCompliance(text, "housing_apt");
      expect(result.ok, text).toBe(false);
      expect(result.violations, text).toContain(violation);
    }
  });

  test("inclusive and benign preference phrasing stays clean", () => {
    const clean = [
      "near a Christian church, all tenants welcome",
      "prefer a quiet tenant",
      "looking for a tenant who likes white walls",
      "service dogs welcome",
      "vouchers welcome",
      "prefer tenants with children welcome",
      "looking for a tenant near the Hispanic market",
      "prefer a tenant who is quiet",
      "prefer a quiet, tidy tenant",
      "prefer a quiet and tidy tenant",
      "prefer a quiet and tidy, tidy tenant",
      "prefer a quiet and tidy neighborhood, all tenants welcome",
      "prefer tenants who don't have pets",
      "prefer a tenant without a car",
    ];
    for (const text of clean) {
      expect(checkFhaCompliance(text, "housing_apt").ok, text).toBe(true);
    }
  });
});
