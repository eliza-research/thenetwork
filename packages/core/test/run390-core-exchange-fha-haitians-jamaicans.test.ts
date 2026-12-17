import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-haitians-jamaicans", () => {
  test("core-exchange-fha-haitians-jamaicans", () => {
    expect(checkFhaCompliance("haitians only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("jamaicans preferred", "housing_apt").violations).toContain("fha_race_or_national_origin"); expect(checkFhaCompliance("no haitians", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no jamaicans", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("no immigrants", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("haitians welcome", "housing_apt").ok).toBe(true); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
    expect(checkFhaCompliance("haitian only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("jamaican preferred", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no haitian", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no jamaican", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("haitian welcome", "housing_apt").ok).toBe(true);
  });
});
