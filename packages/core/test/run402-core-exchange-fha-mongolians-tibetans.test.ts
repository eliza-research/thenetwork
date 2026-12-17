import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-mongolians-tibetans", () => {
  test("core-exchange-fha-mongolians-tibetans", () => {
    expect(checkFhaCompliance("mongolians only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("mongolian only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("tibetans preferred", "housing_apt").violations).toContain("fha_race_or_national_origin"); expect(checkFhaCompliance("no mongolians", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no tibetans", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("no immigrants", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("mongolians welcome", "housing_apt").ok).toBe(true); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
  });
});
