import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-no-arabs-no-mexicans", () => {
  test("core-exchange-fha-no-arabs-no-mexicans", () => {
    expect(checkFhaCompliance("no arabs", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no mexicans", "housing_apt").violations).toContain("fha_race_or_national_origin");
    expect(checkFhaCompliance("no immigrants", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
    expect(checkFhaCompliance("Mexicans only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("Arabs preferred", "housing_apt").violations).toContain("fha_race_or_national_origin");
  });
});
