import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-evangelicals-pentecostals", () => {
  test("core-exchange-fha-evangelicals-pentecostals", () => {
    expect(checkFhaCompliance("evangelicals only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("evangelical only", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("pentecostals preferred", "housing_apt").violations).toContain("fha_religion"); expect(checkFhaCompliance("no evangelicals", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no pentecostals", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("no christians", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("evangelicals welcome", "housing_apt").ok).toBe(true); expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true);
  });
});
