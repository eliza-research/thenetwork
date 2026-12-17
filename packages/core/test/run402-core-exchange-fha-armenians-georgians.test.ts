import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-armenians-georgians", () => {
  test("core-exchange-fha-armenians-georgians", () => {
    expect(checkFhaCompliance("armenians only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("armenian only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("georgians preferred", "housing_apt").violations).toContain("fha_race_or_national_origin"); expect(checkFhaCompliance("no armenians", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no georgians", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("no immigrants", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("armenians welcome", "housing_apt").ok).toBe(true); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
  });
});
