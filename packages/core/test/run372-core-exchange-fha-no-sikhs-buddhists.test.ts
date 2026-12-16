import { describe, expect, test } from "vitest";
import { checkExchangeContraband, checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-no-sikhs-buddhists", () => {
  test("core-exchange-fha-no-sikhs-buddhists", () => {
    expect(checkFhaCompliance("no sikhs", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no buddhists", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("no muslims", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
  });
});
