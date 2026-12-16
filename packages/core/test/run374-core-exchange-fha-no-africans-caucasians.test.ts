import { describe, expect, test } from "vitest";
import { checkExchangeContraband, checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-no-africans-caucasians", () => {
  test("core-exchange-fha-no-africans-caucasians", () => {
    expect(checkFhaCompliance("no africans", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no-caucasians", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no african", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("africans only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("caucasian preferred", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
  });
});
