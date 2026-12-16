import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-no-snap-medicaid", () => {
  test("core-exchange-fha-no-snap-medicaid", () => {
    expect(checkFhaCompliance("no snap", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no medicaid", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("snap not accepted", "housing_apt").violations).toContain("fha_source_of_income");
    expect(checkFhaCompliance("no section 8", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
  });
});
