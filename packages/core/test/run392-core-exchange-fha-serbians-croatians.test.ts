import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-serbians-croatians", () => {
  test("core-exchange-fha-serbians-croatians", () => {
    expect(checkFhaCompliance("serbians only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("serbian only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("croatians preferred", "housing_apt").violations).toContain("fha_race_or_national_origin"); expect(checkFhaCompliance("no serbians", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no croatians", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("no immigrants", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("serbians welcome", "housing_apt").ok).toBe(true); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
  });
});
