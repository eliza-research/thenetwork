import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-laotians-burmese", () => {
  test("core-exchange-fha-laotians-burmese", () => {
    expect(checkFhaCompliance("laotians only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("burmese preferred", "housing_apt").violations).toContain("fha_race_or_national_origin"); expect(checkFhaCompliance("no laotians", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no burmese", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("no immigrants", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("laotians welcome", "housing_apt").ok).toBe(true); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
    expect(checkFhaCompliance("laotian only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("laotian preferred", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no laotian", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("laotian welcome", "housing_apt").ok).toBe(true);
  });
});
