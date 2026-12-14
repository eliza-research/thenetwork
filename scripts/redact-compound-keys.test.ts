import { describe, expect, test } from "vitest";
import { redactSensitive } from "./live-test/safety.ts";

describe("redactSensitive compound key names", () => {
  test("a secret under a compound key name is redacted", () => {
    const cleaned = redactSensitive({
      authToken: "a",
      clientSecret: "b",
      privateKey: "c",
      otpCode: "d",
      "x-auth-token": "e",
      credentials: "f",
      sessionId: "g",
      phoneNumber: "h",
      nested: { apiToken: "i", cookieValue: "j" },
    });
    expect(Object.values(cleaned)).toEqual([
      "[REDACTED]", "[REDACTED]", "[REDACTED]", "[REDACTED]", "[REDACTED]",
      "[REDACTED]", "[REDACTED]", "[REDACTED]",
      { apiToken: "[REDACTED]", cookieValue: "[REDACTED]" },
    ]);
  });

  test("ordinary keys and the exact secret names keep their reading", () => {
    const cleaned = redactSensitive({ name: "sam", count: 3, secretary: "lee", token: "t", password: "p" });
    expect(cleaned).toEqual({ name: "sam", count: 3, secretary: "lee", token: "[REDACTED]", password: "[REDACTED]" });
  });
});
