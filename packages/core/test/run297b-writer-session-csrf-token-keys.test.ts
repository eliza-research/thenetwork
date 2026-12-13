import { describe, expect, test } from "vitest";
import { scrubTrajectoryValue } from "../src/trajectory/writer.ts";

describe("trajectory scrub session/csrf token keys", () => {
  test("x-session-id, session-id, csrf-token, private-token and id-token are redacted", () => {
    const result = scrubTrajectoryValue({
      headers: { "x-session-id": "plainvalue1", "session-id": "plainvalue2", "csrf-token": "plainvalue3", "x-csrf-token": "plainvalue4", "private-token": "plainvalue5", "id-token": "plainvalue6" },
      note: "keep me",
    }) as { value: { headers: Record<string, unknown>; note: string }; leakDetected: boolean };
    expect(result.value.headers["x-session-id"]).toBe("[redacted]");
    expect(result.value.headers["session-id"]).toBe("[redacted]");
    expect(result.value.headers["csrf-token"]).toBe("[redacted]");
    expect(result.value.headers["x-csrf-token"]).toBe("[redacted]");
    expect(result.value.headers["private-token"]).toBe("[redacted]");
    expect(result.value.headers["id-token"]).toBe("[redacted]");
    expect(result.value.note).toBe("keep me");
    expect(result.leakDetected).toBe(true);
  });
});
