import { describe, expect, test } from "vitest";
import { checkExchangeContraband, checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-assistance-dogs", () => {
  test("core-exchange-fha-assistance-dogs", () => {
    expect(checkFhaCompliance("no assistance dogs", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("assistance dogs not allowed", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no-assistance-dog", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("no service dogs", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
  });
});
