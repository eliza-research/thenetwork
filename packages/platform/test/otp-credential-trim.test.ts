import { describe, expect, test } from "vitest";
import { otpCredential } from "../src/otp-config.ts";

describe("otpCredential", () => {
  test("surrounding whitespace is stripped from a present credential", () => {
    expect(otpCredential("  secret-key  ")).toBe("secret-key");
    expect(otpCredential("\tsecret-key\n")).toBe("secret-key");
  });
  test("blank and missing credentials stay missing", () => {
    expect(otpCredential("   ")).toBeUndefined();
    expect(otpCredential("")).toBeUndefined();
    expect(otpCredential(undefined)).toBeUndefined();
    expect(otpCredential("secret-key")).toBe("secret-key");
  });
});
