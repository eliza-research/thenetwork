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
    ];
    for (const text of clean) {
      expect(checkFhaCompliance(text, "housing_apt").ok, text).toBe(true);
    }
  });
});
