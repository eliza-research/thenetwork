import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-no-seniors", () => {
  test("core-exchange-fha-no-seniors", () => {
    expect(checkFhaCompliance("no seniors", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("young professionals only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("under 40 only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no retirees", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true); expect(checkFhaCompliance("no children", "housing_apt").ok).toBe(false);
  });
});
