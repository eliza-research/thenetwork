import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-ethiopians-somalis", () => {
  test("core-exchange-fha-ethiopians-somalis", () => {
    expect(checkFhaCompliance("ethiopians only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("ethiopian only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("somalis preferred", "housing_apt").violations).toContain("fha_race_or_national_origin"); expect(checkFhaCompliance("no ethiopians", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no somalis", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("no immigrants", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("ethiopians welcome", "housing_apt").ok).toBe(true); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
  });
});
