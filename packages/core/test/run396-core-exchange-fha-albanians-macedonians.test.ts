import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-albanians-macedonians", () => {
  test("core-exchange-fha-albanians-macedonians", () => {
    expect(checkFhaCompliance("albanians only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("albanian only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("macedonians preferred", "housing_apt").violations).toContain("fha_race_or_national_origin"); expect(checkFhaCompliance("no albanians", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no macedonians", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("no immigrants", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("albanians welcome", "housing_apt").ok).toBe(true); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
  });
});
