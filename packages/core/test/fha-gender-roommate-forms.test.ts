import { expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

test("a whole-unit listing cannot screen by a gendered roommate form", () => {
  expect(checkFhaCompliance("1BR apartment, looking for a female roommate", "housing_apt").violations).toContain("fha_gender_non_shared_living");
  expect(checkFhaCompliance("1BR apartment, women roommates only", "housing_apt").violations).toContain("fha_gender_non_shared_living");
  expect(checkFhaCompliance("1BR apartment, male roommate wanted", "housing_sublet").violations).toContain("fha_gender_non_shared_living");
});

test("shared-living and ordinary listings keep their current reading", () => {
  expect(checkFhaCompliance("Shared 2BR, looking for a female roommate", "housing_roommate_search").ok).toBe(true);
  expect(checkFhaCompliance("1BR apartment, roommate wanted", "housing_apt").ok).toBe(true);
  expect(checkFhaCompliance("1BR apartment near a women's college", "housing_apt").ok).toBe(true);
});
