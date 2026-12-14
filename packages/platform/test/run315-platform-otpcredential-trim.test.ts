import { describe, expect, test } from "vitest";
import { otpCredential } from "../src/otp-config.ts";

describe("platform-otpcredential-trim", () => {
  test("platform-otpcredential-trim", () => {
    expect(otpCredential("  secret-key  ")).toBe("secret-key");
    expect(otpCredential("   ")).toBeUndefined();
  });
});
