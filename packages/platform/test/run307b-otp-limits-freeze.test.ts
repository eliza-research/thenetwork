import { describe, expect, test } from "vitest";
import { OTP_LIMITS } from "../src/otp.ts";

describe("OTP limits", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(OTP_LIMITS)).toBe(true);
  });
});
