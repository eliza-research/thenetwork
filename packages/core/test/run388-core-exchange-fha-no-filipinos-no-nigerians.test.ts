import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-no-filipinos-no-nigerians", () => {
  test("core-exchange-fha-no-filipinos-no-nigerians", () => {
    expect(checkFhaCompliance("no filipinos", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no nigerians", "housing_apt").violations).toContain("fha_race_or_national_origin");
    expect(checkFhaCompliance("no immigrants", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
    expect(checkFhaCompliance("filipinos only", "housing_apt").violations).toContain("fha_race_or_national_origin"); expect(checkFhaCompliance("nigerians preferred", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("filipinos welcome", "housing_apt").ok).toBe(true); expect(checkFhaCompliance("nigerians welcome", "housing_apt").ok).toBe(true);
  });
});
