import { describe, expect, test } from "vitest";
import { checkExchangeContraband, checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-protestants-only-no", () => {
  test("core-exchange-fha-protestants-only-no", () => {
    expect(checkFhaCompliance("protestants only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no protestants", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no-protestant", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("christians only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
  });
});
