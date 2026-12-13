import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("FHA gender exclusion phrasing", () => {
  test("exclusion forms read as gender discrimination outside shared living", () => {
    for (const text of [
      "1BR studio sublet, no women tenants",
      "Sunny 2BR, no men",
      "1BR Brooklyn, no female applicants",
      "Quiet unit, women not allowed",
      "2BR sublet, male tenants not accepted",
      "1BR studio, ladies not welcome",
      "Men need not apply, 1BR available",
    ]) {
      expect(checkFhaCompliance(text, "housing_apt").violations).toContain("fha_gender_non_shared_living");
    }
    expect(checkFhaCompliance("2BR sublet, male tenants not accepted", "housing_sublet").violations)
      .toContain("fha_gender_non_shared_living");
  });

  test("the shared-living carveout still applies to the exclusion forms", () => {
    expect(checkFhaCompliance("Shared 2BR in Astoria, no men", "housing_room_shared").ok).toBe(true);
    expect(checkFhaCompliance("Roommate search, no women", "housing_roommate_search").ok).toBe(true);
  });

  test("inclusive phrasing stays clean", () => {
    for (const text of [
      "Sunny 2BR, women and men welcome, no man cave",
      "No, women and men are welcome here",
      "Sunny 2BR near the park, all welcome",
    ]) {
      expect(checkFhaCompliance(text, "housing_apt").ok).toBe(true);
    }
  });
});
