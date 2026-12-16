import { describe, expect, test } from "vitest";
import { checkExchangeContraband, checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-no-single-parents-expectant-mothers", () => {
  test("core-exchange-fha-no-single-parents-expectant-mothers", () => {
    expect(checkFhaCompliance("no single parents", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no expectant mothers", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("no children", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
  });
});
