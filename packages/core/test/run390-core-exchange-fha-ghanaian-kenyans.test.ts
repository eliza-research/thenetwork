import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-ghanaian-kenyans", () => {
  test("core-exchange-fha-ghanaian-kenyans", () => {
    expect(checkFhaCompliance("ghanaian only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("kenyans preferred", "housing_apt").violations).toContain("fha_race_or_national_origin"); expect(checkFhaCompliance("no ghanaian", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no kenyans", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("no immigrants", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("ghanaian welcome", "housing_apt").ok).toBe(true); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
    expect(checkFhaCompliance("ghanaians only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("kenyan only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no ghanaians", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no kenyan", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("kenyan welcome", "housing_apt").ok).toBe(true);
  });
});
