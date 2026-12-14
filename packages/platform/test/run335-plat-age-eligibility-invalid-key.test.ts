import { describe, expect, test } from "vitest";
import { signupEligibilityAt } from "../src/age.ts";

describe("plat-age-eligibility-invalid-key", () => {
  test("plat-age-eligibility-invalid-key", () => {
    expect(signupEligibilityAt(20261340)).toBeNaN(); expect(signupEligibilityAt(20260230)).toBeNaN();
    expect(signupEligibilityAt(20000115)).toBe(Date.UTC(2018, 0, 15, 12)); expect(signupEligibilityAt(20230229)).toBeNaN(); expect(signupEligibilityAt(-20000115)).toBeNaN(); expect(signupEligibilityAt(20000115.5)).toBeNaN();
  });
});
