import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-iraqis-syrians", () => {
  test("core-exchange-fha-iraqis-syrians", () => {
    expect(checkFhaCompliance("iraqis only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("syrians preferred", "housing_apt").violations).toContain("fha_race_or_national_origin"); expect(checkFhaCompliance("no iraqis", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no syrians", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("no immigrants", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("iraqis welcome", "housing_apt").ok).toBe(true); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
    expect(checkFhaCompliance("iraqi only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("syrian preferred", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no iraqi", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no syrian", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("iraqi welcome", "housing_apt").ok).toBe(true);
  });
});
