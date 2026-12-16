import { describe, expect, test } from "vitest";
import { checkExchangeContraband, checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-housing-choice-vouchers", () => {
  test("core-exchange-fha-housing-choice-vouchers", () => {
    expect(checkFhaCompliance("no housing choice vouchers", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("housing choice vouchers not accepted", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no-housing-choice-voucher", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("no vouchers", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
  });
});
