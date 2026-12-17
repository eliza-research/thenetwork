import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-afghans-iranians", () => {
  test("core-exchange-fha-afghans-iranians", () => {
    expect(checkFhaCompliance("afghans only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("iranians preferred", "housing_apt").violations).toContain("fha_race_or_national_origin"); expect(checkFhaCompliance("no afghans", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no iranians", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("no immigrants", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("afghans welcome", "housing_apt").ok).toBe(true); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
    expect(checkFhaCompliance("afghan only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("iranian preferred", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no afghan", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no iranian", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("afghan welcome", "housing_apt").ok).toBe(true);
  });
});
