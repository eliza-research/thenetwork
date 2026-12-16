import { describe, expect, test } from "vitest";
import { checkExchangeContraband, checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-no-catholics-hindus-mormons", () => {
  test("core-exchange-fha-no-catholics-hindus-mormons", () => {
    expect(checkFhaCompliance("no catholics", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no-hindus", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no mormons", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("catholics only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
  });
});
