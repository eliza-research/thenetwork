import { describe, expect, test } from "vitest";
import { signupEligibilityAt } from "../src/age.ts";

describe("plat-signup-eligibility-invalid-date", () => {
  test("plat-signup-eligibility-invalid-date", () => {
    expect(Number.isNaN(signupEligibilityAt(20000230))).toBe(true);
    expect(Number.isNaN(signupEligibilityAt(20001301))).toBe(true);
    expect(Number.isFinite(signupEligibilityAt(20000115))).toBe(true);
  });
});
