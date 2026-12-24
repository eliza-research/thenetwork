import { describe, expect, test } from "vitest";
import { otpCredential } from "../src/otp-config.ts";

describe("otpCredential", () => {
  test("a padded credential comes back trimmed, as the provider expects it", () => {
    expect(otpCredential("  AC123\n")).toBe("AC123");
    expect(otpCredential("\tsecret ")).toBe("secret");
  });

  test("a blank credential is still missing", () => {
    expect(otpCredential("   ")).toBeUndefined();
    expect(otpCredential(undefined)).toBeUndefined();
  });
});
