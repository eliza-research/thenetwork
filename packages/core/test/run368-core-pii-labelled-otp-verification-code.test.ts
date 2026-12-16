import { describe, expect, test } from "vitest";
import { maskPii } from "../src/pii.ts";

describe("core-pii-labelled-otp-verification-code", () => {
  test("core-pii-labelled-otp-verification-code", () => {
    expect(maskPii("my otp is 4821 ok")).not.toContain("4821"); expect(maskPii("verification code: 90210")).not.toContain("90210"); expect(maskPii("security code = 123")).not.toContain("123");
    expect(maskPii("room 4821")).toContain("4821"); expect(maskPii("zip 10001")).toContain("10001");
  });
});
