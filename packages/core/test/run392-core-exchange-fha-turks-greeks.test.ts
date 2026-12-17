import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-turks-greeks", () => {
  test("core-exchange-fha-turks-greeks", () => {
    expect(checkFhaCompliance("turks only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("turk only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("greeks preferred", "housing_apt").violations).toContain("fha_race_or_national_origin"); expect(checkFhaCompliance("no turks", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no greeks", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("no immigrants", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("turks welcome", "housing_apt").ok).toBe(true); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
  });
});
