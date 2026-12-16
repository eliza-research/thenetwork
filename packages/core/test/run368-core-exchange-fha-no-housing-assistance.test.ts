import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-no-housing-assistance", () => {
  test("core-exchange-fha-no-housing-assistance", () => {
    expect(checkFhaCompliance("no housing assistance", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no rent subsidy", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no public housing", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true); expect(checkFhaCompliance("no section 8", "housing_apt").ok).toBe(false);
  });
});
