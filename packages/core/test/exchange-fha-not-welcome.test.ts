import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("FHA postposed exclusion forms", () => {
  test("a protected group stated as not welcome is refused like the no-group form", () => {
    expect(checkFhaCompliance("Sunny 2BR, Muslims not welcome", "housing_apt").violations).toContain("fha_religion");
    expect(checkFhaCompliance("Sunny 2BR, Latinos not welcome", "housing_apt").violations).toContain("fha_race_or_national_origin");
    expect(checkFhaCompliance("Sunny 2BR, immigrants not welcome", "housing_apt").violations).toContain("fha_race_or_national_origin");
    expect(checkFhaCompliance("Sunny 2BR, foreigners not allowed", "housing_apt").violations).toContain("fha_race_or_national_origin");
    expect(checkFhaCompliance("Sunny 2BR, non-citizens not welcome", "housing_apt").violations).toContain("fha_race_or_national_origin");
    expect(checkFhaCompliance("Sunny 2BR, Spanish speakers not welcome", "housing_apt").violations).toContain("fha_race_or_national_origin");
    expect(checkFhaCompliance("Sunny 2BR, pregnant women not welcome", "housing_apt").violations).toContain("fha_familial_status");
    expect(checkFhaCompliance("Sunny 2BR, families with kids not welcome", "housing_apt").violations).toContain("fha_familial_status");
    expect(checkFhaCompliance("1BR Brooklyn, Section 8 tenants not accepted", "housing_apt").violations).toContain("fha_source_of_income");
  });

  test("person-noun preference and no-group-people forms are refused", () => {
    expect(checkFhaCompliance("Sunny 2BR, white people only", "housing_apt").violations).toContain("fha_race_or_national_origin");
    expect(checkFhaCompliance("Sunny 2BR, no white people", "housing_apt").violations).toContain("fha_race_or_national_origin");
    expect(checkFhaCompliance("Sunny 2BR, no Spanish speakers", "housing_apt").violations).toContain("fha_race_or_national_origin");
    expect(checkFhaCompliance("Sunny 2BR, US citizens preferred", "housing_apt").violations).toContain("fha_race_or_national_origin");
    expect(checkFhaCompliance("Quiet unit, Christian tenants preferred", "housing_apt").violations).toContain("fha_religion");
  });

  test("welcoming listings stay clean", () => {
    expect(checkFhaCompliance("Sunny 2BR near the mosque and Christian school, Muslims and Christians welcome, Spanish speakers welcome", "housing_apt").ok).toBe(true);
    expect(checkFhaCompliance("Sunny 2BR, white walls, families with kids welcome, pregnant women welcome, Section 8 tenants welcome", "housing_apt").ok).toBe(true);
    expect(checkFhaCompliance("Sunny 2BR, immigrants and foreigners welcome, all citizens and non-citizens welcome", "housing_apt").ok).toBe(true);
  });
});
