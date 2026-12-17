import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-guatemalans-hondurans", () => {
  test("core-exchange-fha-guatemalans-hondurans", () => {
    expect(checkFhaCompliance("guatemalans only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("guatemalan only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("hondurans preferred", "housing_apt").violations).toContain("fha_race_or_national_origin"); expect(checkFhaCompliance("no guatemalans", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no hondurans", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("no immigrants", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("guatemalans welcome", "housing_apt").ok).toBe(true); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
  });
});
