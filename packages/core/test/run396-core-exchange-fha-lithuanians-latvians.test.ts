import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-lithuanians-latvians", () => {
  test("core-exchange-fha-lithuanians-latvians", () => {
    expect(checkFhaCompliance("lithuanians only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("lithuanian only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("latvians preferred", "housing_apt").violations).toContain("fha_race_or_national_origin"); expect(checkFhaCompliance("no lithuanians", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no latvians", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("no immigrants", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("lithuanians welcome", "housing_apt").ok).toBe(true); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
  });
});
