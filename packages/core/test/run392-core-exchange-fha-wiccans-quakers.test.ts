import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-wiccans-quakers", () => {
  test("core-exchange-fha-wiccans-quakers", () => {
    expect(checkFhaCompliance("wiccans only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("wiccan only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("quakers preferred", "housing_apt").violations).toContain("fha_religion"); expect(checkFhaCompliance("no wiccans", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no quakers", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("no christians", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("wiccans welcome", "housing_apt").ok).toBe(true); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
  });
});
