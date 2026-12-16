import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-no-newborns-young-children", () => {
  test("core-exchange-fha-no-newborns-young-children", () => {
    expect(checkFhaCompliance("no newborns", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no young children", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no preschoolers", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true); expect(checkFhaCompliance("no children", "housing_apt").ok).toBe(false);
  });
});
