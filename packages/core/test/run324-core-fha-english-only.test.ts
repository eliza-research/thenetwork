import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-fha-english-only", () => {
  test("core-fha-english-only", () => {
    expect(checkFhaCompliance("English only tenants please", "housing_apt").violations).toContain("fha_race_or_national_origin");
    expect(checkFhaCompliance("Fluent English required", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("English-speaking roommates welcome", "housing_apt").ok).toBe(true);
  });
});
