import { describe, expect, test } from "vitest";
import { otpCredential } from "../src/otp-config.ts";

describe("plat-otp-credential-trim", () => {
  test("plat-otp-credential-trim", () => {
    expect(otpCredential("  secret-key  ")).toBe("secret-key");
    expect(otpCredential("   ")).toBeUndefined();
    expect(otpCredential(undefined)).toBeUndefined();
  });
});
