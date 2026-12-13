import { describe, expect, test } from "vitest";
import { scrubTrajectoryValue } from "../src/trajectory/writer.ts";

describe("trajectory scrub bearer and credentials keys", () => {
  test("bearer, credential and credentials are redacted", () => {
    const result = scrubTrajectoryValue({
      bearer: "plainvalue1",
      credential: "plainvalue2",
      credentials: { user: "plainvalue3" },
      note: "keep me",
    }) as { value: Record<string, unknown>; leakDetected: boolean };
    expect(result.value.bearer).toBe("[redacted]");
    expect(result.value.credential).toBe("[redacted]");
    expect(result.value.credentials).toBe("[redacted]");
    expect(result.value.note).toBe("keep me");
    expect(result.leakDetected).toBe(true);
  });
});
