import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-bolivians-peruvians", () => {
  test("core-exchange-fha-bolivians-peruvians", () => {
    expect(checkFhaCompliance("bolivians only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("bolivian only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("peruvians preferred", "housing_apt").violations).toContain("fha_race_or_national_origin"); expect(checkFhaCompliance("no bolivians", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no peruvians", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("no immigrants", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("bolivians welcome", "housing_apt").ok).toBe(true); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
  });
});
