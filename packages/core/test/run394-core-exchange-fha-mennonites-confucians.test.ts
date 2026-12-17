import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-mennonites-confucians", () => {
  test("core-exchange-fha-mennonites-confucians", () => {
    expect(checkFhaCompliance("mennonites only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("mennonite only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("confucians preferred", "housing_apt").violations).toContain("fha_religion"); expect(checkFhaCompliance("no mennonites", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no confucians", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("no christians", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("mennonites welcome", "housing_apt").ok).toBe(true); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
  });
});
