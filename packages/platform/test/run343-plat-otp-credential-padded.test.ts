import { describe, expect, test } from "vitest";
import { otpCredential } from "../src/otp-config.ts";

describe("plat-otp-credential-padded", () => {
  test("plat-otp-credential-padded", () => {
    expect(otpCredential("  secret-value  ")).toBe("secret-value");
    expect(otpCredential("   ")).toBeUndefined();
    expect(otpCredential(undefined)).toBeUndefined();
  });
});
