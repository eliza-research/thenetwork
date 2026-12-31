import { describe, expect, test } from "vitest";
import { otpCredential } from "../src/otp-config.ts";

describe("otpCredential", () => {
  test("a padded credential reads as the credential it names", () => {
    expect(otpCredential("  secret-key\n")).toBe("secret-key");
    expect(otpCredential("secret-key")).toBe("secret-key");
  });

  test("blank and missing credentials stay missing", () => {
    expect(otpCredential("   ")).toBeUndefined();
    expect(otpCredential(undefined)).toBeUndefined();
  });
});
