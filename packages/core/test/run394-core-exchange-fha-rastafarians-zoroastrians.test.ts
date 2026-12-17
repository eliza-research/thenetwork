import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-rastafarians-zoroastrians", () => {
  test("core-exchange-fha-rastafarians-zoroastrians", () => {
    expect(checkFhaCompliance("rastafarians only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("rastafarian only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("zoroastrians preferred", "housing_apt").violations).toContain("fha_religion"); expect(checkFhaCompliance("no rastafarians", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no zoroastrians", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("no christians", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("rastafarians welcome", "housing_apt").ok).toBe(true); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
  });
});
