import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-sri-lankans-nepalis", () => {
  test("core-exchange-fha-sri-lankans-nepalis", () => {
    expect(checkFhaCompliance("sri lankans only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("nepalis preferred", "housing_apt").violations).toContain("fha_race_or_national_origin"); expect(checkFhaCompliance("no sri lankans", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no nepalis", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("no immigrants", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("sri lankans welcome", "housing_apt").ok).toBe(true); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
    expect(checkFhaCompliance("sri lankan only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("nepali preferred", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no sri lankan", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no nepali", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("sri lankan welcome", "housing_apt").ok).toBe(true);
  });
});
