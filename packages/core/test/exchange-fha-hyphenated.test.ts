import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("Local Exchange Fair Housing (FHA) hyphenated statements", () => {
  test("blocks hyphenated spellings of the same discriminatory statements", () => {
    expect(checkFhaCompliance("Sunny 2BR, whites-only", "housing_apt").violations).toContain("fha_race_or_national_origin");
    expect(checkFhaCompliance("Sunny 2BR apartment, citizens-only", "housing_apt").violations).toContain("fha_race_or_national_origin");
    expect(checkFhaCompliance("2BR lease takeover, no-kids", "housing_sublet").violations).toContain("fha_familial_status");
    expect(checkFhaCompliance("Apartment available, no-service-dogs", "housing_apt").violations).toContain("fha_disability_or_service_animal");
    expect(checkFhaCompliance("1BR Brooklyn, service-animals not allowed", "housing_apt").violations).toContain("fha_disability_or_service_animal");
    expect(checkFhaCompliance("1BR Brooklyn, no-section-8", "housing_apt").violations).toContain("fha_source_of_income");
    expect(checkFhaCompliance("1BR Brooklyn, section-8 not accepted", "housing_apt").violations).toContain("fha_source_of_income");
    expect(checkFhaCompliance("1BR studio sublet, women-only", "housing_apt").violations).toContain("fha_gender_non_shared_living");
  });

  test("the shared-living gender carveout still applies to hyphenated forms", () => {
    expect(checkFhaCompliance("Shared 2BR in Astoria, women-only", "housing_room_shared").ok).toBe(true);
    expect(checkFhaCompliance("Shared 2BR, whites-only", "housing_room_shared").ok).toBe(false);
  });

  test("ordinary hyphenated listings stay clean", () => {
    expect(checkFhaCompliance("Sunny 2BR, kid-friendly building, section-8-friendly, service-dog-friendly, near the Christian school", "housing_apt").ok).toBe(true);
  });
});
