import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-lutherans-methodists", () => {
  test("core-exchange-fha-lutherans-methodists", () => {
    expect(checkFhaCompliance("lutherans only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("lutheran only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("methodists preferred", "housing_apt").violations).toContain("fha_religion"); expect(checkFhaCompliance("no lutherans", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no methodists", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("no christians", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("lutherans welcome", "housing_apt").ok).toBe(true); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
  });
});
