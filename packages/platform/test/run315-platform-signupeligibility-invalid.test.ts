import { describe, expect, test } from "vitest";
import { signupEligibilityAt } from "../src/age.ts";

describe("platform-signupeligibility-invalid", () => {
  test("platform-signupeligibility-invalid", () => {
    expect(signupEligibilityAt(20000230)).toBeNaN();
    expect(Number.isFinite(signupEligibilityAt(20000229))).toBe(true);
  });
});
