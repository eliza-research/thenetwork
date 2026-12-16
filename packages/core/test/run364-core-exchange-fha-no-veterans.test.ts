import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-no-veterans", () => {
  test("core-exchange-fha-no-veterans", () => {
    expect(checkFhaCompliance("no veterans", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("civilians only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no military", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true); expect(checkFhaCompliance("no children", "housing_apt").ok).toBe(false);
  });
});
