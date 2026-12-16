import { describe, expect, test } from "vitest";
import { checkExchangeContraband, checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-sikhs-buddhists-only", () => {
  test("core-exchange-fha-sikhs-buddhists-only", () => {
    expect(checkFhaCompliance("sikhs only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("buddhists only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("sikh tenants only", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("christians only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
  });
});
