import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-malaysians-indonesians", () => {
  test("core-exchange-fha-malaysians-indonesians", () => {
    expect(checkFhaCompliance("malaysians only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("indonesians preferred", "housing_apt").violations).toContain("fha_race_or_national_origin"); expect(checkFhaCompliance("no malaysians", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no indonesians", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("no immigrants", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("malaysians welcome", "housing_apt").ok).toBe(true); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
    expect(checkFhaCompliance("malaysian only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("indonesian preferred", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no malaysian", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no indonesian", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("malaysian welcome", "housing_apt").ok).toBe(true);
  });
});
