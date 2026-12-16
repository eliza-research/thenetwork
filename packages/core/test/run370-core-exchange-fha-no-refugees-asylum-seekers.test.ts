import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-no-refugees-asylum-seekers", () => {
  test("core-exchange-fha-no-refugees-asylum-seekers", () => {
    expect(checkFhaCompliance("no refugees", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no asylum seekers", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true); expect(checkFhaCompliance("no immigrants", "housing_apt").ok).toBe(false);
  });
});
