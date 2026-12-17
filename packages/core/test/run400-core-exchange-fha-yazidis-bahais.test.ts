import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-yazidis-bahais", () => {
  test("core-exchange-fha-yazidis-bahais", () => {
    expect(checkFhaCompliance("yazidis only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("yazidi only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("bahais preferred", "housing_apt").violations).toContain("fha_religion"); expect(checkFhaCompliance("no yazidis", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no bahais", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("no christians", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("yazidis welcome", "housing_apt").ok).toBe(true); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
  });
});
