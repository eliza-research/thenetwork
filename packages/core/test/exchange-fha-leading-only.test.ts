import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("FHA leading-only statements", () => {
  test("a protected class after a leading 'only' screens like the trailing 'X only' form", () => {
    expect(checkFhaCompliance("Sunny 2BR, only whites", "housing_apt").violations).toContain("fha_race_or_national_origin");
    expect(checkFhaCompliance("Sunny 2BR, only US citizens", "housing_apt").violations).toContain("fha_race_or_national_origin");
    expect(checkFhaCompliance("Sunny 2BR, only a white tenant", "housing_apt").violations).toContain("fha_race_or_national_origin");
    expect(checkFhaCompliance("Quiet unit, only Christians", "housing_apt").violations).toContain("fha_religion");
    expect(checkFhaCompliance("Quiet unit, only Muslim tenants", "housing_apt").violations).toContain("fha_religion");
    expect(checkFhaCompliance("2BR sublet, only adults", "housing_sublet").violations).toContain("fha_familial_status");
    expect(checkFhaCompliance("2BR sublet, only singles", "housing_sublet").violations).toContain("fha_familial_status");
    expect(checkFhaCompliance("1BR Brooklyn, only able-bodied tenants", "housing_apt").violations).toContain("fha_disability_or_service_animal");
    expect(checkFhaCompliance("Quiet unit, only atheists", "housing_apt").violations).toContain("fha_religion");
    expect(checkFhaCompliance("Quiet unit, only atheist tenants", "housing_apt").violations).toContain("fha_religion");
    expect(checkFhaCompliance("Sunny 2BR, only native-born", "housing_apt").violations).toContain("fha_race_or_national_origin");
    expect(checkFhaCompliance("Sunny 2BR, only non-Section 8 tenants", "housing_apt").violations).toContain("fha_source_of_income");
    expect(checkFhaCompliance("Sunny 2BR, only non-voucher tenants", "housing_apt").violations).toContain("fha_source_of_income");
    expect(checkFhaCompliance("Sunny 2BR, only a Christian", "housing_apt").violations).toContain("fha_religion");
    expect(checkFhaCompliance("Sunny 2BR, only a white", "housing_apt").violations).toContain("fha_race_or_national_origin");
    expect(checkFhaCompliance("Quiet unit, only a Muslim.", "housing_apt").violations).toContain("fha_religion");
    expect(checkFhaCompliance("Sunny 2BR, only Jewish", "housing_apt").violations).toContain("fha_religion");
    expect(checkFhaCompliance("Sunny 2BR, only kosher", "housing_apt").violations).toContain("fha_religion");
    expect(checkFhaCompliance("Sunny 2BR, only halal tenants", "housing_apt").violations).toContain("fha_religion");
    expect(checkFhaCompliance("Sunny 2BR, only a Jewish", "housing_apt").violations).toContain("fha_religion");
    expect(checkFhaCompliance("Sunny 2BR, only a middle eastern", "housing_apt").violations).toContain("fha_race_or_national_origin");
  });

  test("ordinary 'only' listings stay clean", () => {
    expect(checkFhaCompliance("Sunny 2BR, only a short walk to the Christian school, kids welcome", "housing_apt").ok).toBe(true);
    expect(checkFhaCompliance("Quiet unit near the only Muslim community center in the area", "housing_apt").ok).toBe(true);
    expect(checkFhaCompliance("Sunny 2BR, only a Christian school nearby, kids welcome", "housing_apt").ok).toBe(true);
    expect(checkFhaCompliance("2BR sublet, only two blocks from the park, service animals welcome", "housing_sublet").ok).toBe(true);
    expect(checkFhaCompliance("2BR family apartment, rooftop hot tub is for only adults after 9pm, kids welcome", "housing_apt").ok).toBe(true);
    expect(checkFhaCompliance("Sunny 2BR, only kosher meals are served in the building, kids welcome", "housing_apt").ok).toBe(true);
    expect(checkFhaCompliance("Quiet unit near the only Jewish community center in the area", "housing_apt").ok).toBe(true);
  });
});
