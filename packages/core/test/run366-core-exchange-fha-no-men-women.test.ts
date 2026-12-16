import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-no-men-women", () => {
  test("core-exchange-fha-no-men-women", () => {
    expect(checkFhaCompliance("no men", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no women", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true); expect(checkFhaCompliance("women only", "housing_apt").ok).toBe(false);
  });
});
