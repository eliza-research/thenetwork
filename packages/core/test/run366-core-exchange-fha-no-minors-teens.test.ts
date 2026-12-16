import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-no-minors-teens", () => {
  test("core-exchange-fha-no-minors-teens", () => {
    expect(checkFhaCompliance("no minors", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no teenagers", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no teens", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true); expect(checkFhaCompliance("no children", "housing_apt").ok).toBe(false);
  });
});
