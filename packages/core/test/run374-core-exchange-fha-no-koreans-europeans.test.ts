import { describe, expect, test } from "vitest";
import { checkExchangeContraband, checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-no-koreans-europeans", () => {
  test("core-exchange-fha-no-koreans-europeans", () => {
    expect(checkFhaCompliance("no koreans", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no-europeans", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no korean", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("koreans only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("european preferred", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
  });
});
