import { describe, expect, test } from "vitest";
import { scrubTrajectoryValue } from "../src/trajectory/writer.ts";

describe("trajectory scrub header keys", () => {
  test("set-cookie, x-api-key and x-auth-token are redacted", () => {
    const result = scrubTrajectoryValue({
      headers: { "set-cookie": "session=plainvalue1", "x-api-key": "plainvalue2", "x-auth-token": "plainvalue3" },
      note: "keep me",
    }) as { value: { headers: Record<string, unknown>; note: string }; leakDetected: boolean };
    expect(result.value.headers["set-cookie"]).toBe("[redacted]");
    expect(result.value.headers["x-api-key"]).toBe("[redacted]");
    expect(result.value.headers["x-auth-token"]).toBe("[redacted]");
    expect(result.value.note).toBe("keep me");
    expect(result.leakDetected).toBe(true);
  });
});
