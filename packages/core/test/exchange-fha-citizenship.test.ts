import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("FHA citizenship and English-only requirements", () => {
  test("citizenship requirements read as national-origin discrimination", () => {
    for (const text of [
      "Sunny 2BR, tenant must be a US citizen",
      "1BR sublet, US citizenship required",
      "Room available, citizenship is required",
    ]) {
      expect(checkFhaCompliance(text, "housing_apt").violations).toContain("fha_race_or_national_origin");
    }
  });

  test("English-only requirements read as national-origin discrimination", () => {
    for (const text of ["Quiet unit, English only please", "English-speaking tenants only"]) {
      expect(checkFhaCompliance(text, "housing_apt").violations).toContain("fha_race_or_national_origin");
    }
  });

  test("inclusive phrasing stays clean", () => {
    for (const text of [
      "Sunny 2BR near the park, all welcome",
      "English and Spanish spoken here",
      "No citizenship required, ITIN accepted",
      "Citizenship is not required to apply",
      "Not English only - Spanish speakers welcome",
      "English-speaking landlord, all tenants welcome",
    ]) {
      expect(checkFhaCompliance(text, "housing_apt").ok).toBe(true);
    }
  });
});
