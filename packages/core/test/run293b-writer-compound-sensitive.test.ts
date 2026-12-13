import { describe, expect, test } from "vitest";
import { scrubTrajectoryValue } from "../src/trajectory/writer.ts";

describe("trajectory scrub compound credential keys", () => {
  test("authToken, sessionToken, passwordHash and otpCode are redacted", () => {
    const result = scrubTrajectoryValue({
      authToken: "a",
      sessionToken: "b",
      bearerToken: "c",
      passwordHash: "d",
      otpCode: "123456",
      note: "keep",
    });
    expect(result.value).toEqual({
      authToken: "[redacted]",
      sessionToken: "[redacted]",
      bearerToken: "[redacted]",
      passwordHash: "[redacted]",
      otpCode: "[redacted]",
      note: "keep",
    });
    expect(result.leakDetected).toBe(true);
  });
});
