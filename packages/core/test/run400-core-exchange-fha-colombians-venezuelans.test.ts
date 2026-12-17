import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-colombians-venezuelans", () => {
  test("core-exchange-fha-colombians-venezuelans", () => {
    expect(checkFhaCompliance("colombians only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("colombian only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("venezuelans preferred", "housing_apt").violations).toContain("fha_race_or_national_origin"); expect(checkFhaCompliance("no colombians", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no venezuelans", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("no immigrants", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("colombians welcome", "housing_apt").ok).toBe(true); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
  });
});
