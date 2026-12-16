import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-no-single-parents-expectant-mothers", () => {
  test("core-exchange-fha-no-single-parents-expectant-mothers", () => {
    expect(checkFhaCompliance("no single parents", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no expectant mothers", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("no children", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
    expect(checkFhaCompliance("no single parent", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no expectant mother", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("no single-parents", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("single parents not welcome", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("expectant mothers not allowed", "housing_apt").ok).toBe(false);
  });
});
