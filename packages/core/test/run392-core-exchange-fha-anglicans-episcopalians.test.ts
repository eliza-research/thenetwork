import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-anglicans-episcopalians", () => {
  test("core-exchange-fha-anglicans-episcopalians", () => {
    expect(checkFhaCompliance("anglicans only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("anglican only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("episcopalians preferred", "housing_apt").violations).toContain("fha_religion"); expect(checkFhaCompliance("no anglicans", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no episcopalians", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("no christians", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("anglicans welcome", "housing_apt").ok).toBe(true); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
  });
});
