import { describe, expect, test } from "vitest";
import { scrubTrajectoryValue } from "../src/trajectory/writer.ts";

describe("trajectory scrub session-cookie/jwt keys", () => {
  test("x-session-token, session-cookie, auth-cookie, jwt and tokenId are redacted", () => {
    const result = scrubTrajectoryValue({
      headers: { "x-session-token": "plainvalue1", "session-cookie": "plainvalue2", "auth-cookie": "plainvalue3" },
      jwt: "plainvalue4",
      tokenId: "plainvalue5",
      note: "keep me",
    }) as { value: { headers: Record<string, unknown>; jwt: unknown; tokenId: unknown; note: string }; leakDetected: boolean };
    expect(result.value.headers["x-session-token"]).toBe("[redacted]");
    expect(result.value.headers["session-cookie"]).toBe("[redacted]");
    expect(result.value.headers["auth-cookie"]).toBe("[redacted]");
    expect(result.value.jwt).toBe("[redacted]");
    expect(result.value.tokenId).toBe("[redacted]");
    expect(result.value.note).toBe("keep me");
    expect(result.leakDetected).toBe(true);
  });
});
