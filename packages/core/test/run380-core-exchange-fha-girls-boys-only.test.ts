import { describe, expect, test } from "vitest";
import { checkExchangeContraband, checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-girls-boys-only", () => {
  test("core-exchange-fha-girls-boys-only", () => {
    expect(checkFhaCompliance("girls only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("boys only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("looking for a girl tenant", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("women only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
  });
});
