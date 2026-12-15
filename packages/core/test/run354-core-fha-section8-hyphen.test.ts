import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-fha-section8-hyphen", () => {
  test("core-fha-section8-hyphen", () => {
    { expect(checkFhaCompliance("No Section-8 vouchers", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("Section-8 not accepted", "housing_apt").ok).toBe(false); }
    { expect(checkFhaCompliance("No Section 8 vouchers", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("Section 8 welcome here", "housing_apt").ok).toBe(true); }
  });
});
