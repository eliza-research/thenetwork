import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-vietnamese-cambodians", () => {
  test("core-exchange-fha-vietnamese-cambodians", () => {
    expect(checkFhaCompliance("vietnamese only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("cambodians preferred", "housing_apt").violations).toContain("fha_race_or_national_origin"); expect(checkFhaCompliance("no vietnamese", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no cambodians", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("no immigrants", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("vietnamese welcome", "housing_apt").ok).toBe(true); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
    expect(checkFhaCompliance("cambodian only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("cambodian preferred", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no cambodian", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("cambodian welcome", "housing_apt").ok).toBe(true);
  });
});
