import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-romanians-bulgarians", () => {
  test("core-exchange-fha-romanians-bulgarians", () => {
    expect(checkFhaCompliance("romanians only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("romanian only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("bulgarians preferred", "housing_apt").violations).toContain("fha_race_or_national_origin"); expect(checkFhaCompliance("no romanians", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no bulgarians", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("no immigrants", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("romanians welcome", "housing_apt").ok).toBe(true); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
  });
});
