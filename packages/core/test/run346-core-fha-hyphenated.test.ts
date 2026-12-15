import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-fha-hyphenated", () => {
  test("core-fha-hyphenated", () => {
    { expect(checkFhaCompliance("women-only apartment", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no section-8", "housing_apt").ok).toBe(false); }
    { expect(checkFhaCompliance("sunny apartment near the park", "housing_apt").ok).toBe(true); expect(checkFhaCompliance("women only apartment", "housing_apt").ok).toBe(false); }
  });
});
