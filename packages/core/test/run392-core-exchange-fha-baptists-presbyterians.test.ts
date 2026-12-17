import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-baptists-presbyterians", () => {
  test("core-exchange-fha-baptists-presbyterians", () => {
    expect(checkFhaCompliance("baptists only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("baptist only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("presbyterians preferred", "housing_apt").violations).toContain("fha_religion"); expect(checkFhaCompliance("no baptists", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no presbyterians", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("no christians", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("baptists welcome", "housing_apt").ok).toBe(true); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
  });
});
