import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-no-sikhs-buddhists", () => {
  test("core-exchange-fha-no-sikhs-buddhists", () => {
    expect(checkFhaCompliance("no sikhs", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no buddhists", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("no muslims", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
    expect(checkFhaCompliance("sikhs only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("buddhists preferred", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("sikh tenants only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("buddhist tenants only", "housing_apt").ok).toBe(false);
  });
});
