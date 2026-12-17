import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-no-pakistanis-no-bangladeshis", () => {
  test("core-exchange-fha-no-pakistanis-no-bangladeshis", () => {
    expect(checkFhaCompliance("no pakistanis", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no bangladeshis", "housing_apt").violations).toContain("fha_race_or_national_origin");
    expect(checkFhaCompliance("no immigrants", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
  });
});
