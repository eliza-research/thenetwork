import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-taoists-shinto", () => {
  test("core-exchange-fha-taoists-shinto", () => {
    expect(checkFhaCompliance("taoists only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("shinto preferred", "housing_apt").violations).toContain("fha_religion"); expect(checkFhaCompliance("no taoists", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no shinto", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("no christians", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("taoists welcome", "housing_apt").ok).toBe(true); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
    expect(checkFhaCompliance("taoist only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("taoist preferred", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no taoist", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("taoist welcome", "housing_apt").ok).toBe(true);
  });
});
