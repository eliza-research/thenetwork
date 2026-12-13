import { describe, expect, test } from "vitest";
import { scrubTrajectoryValue } from "../src/trajectory/writer.ts";

describe("trajectory sensitive key separators", () => {
  test("hyphenated and compound secret keys are redacted", () => {
    const { value, leakDetected } = scrubTrajectoryValue({
      "api-key": "plainvalue1",
      "access-token": "plainvalue2",
      phone_number: "plainvalue3",
      client_secret: "plainvalue4",
      note: "keep me",
    }) as { value: Record<string, unknown>; leakDetected: boolean };
    expect(value["api-key"]).toBe("[redacted]");
    expect(value["access-token"]).toBe("[redacted]");
    expect(value.phone_number).toBe("[redacted]");
    expect(value.client_secret).toBe("[redacted]");
    expect(value.note).toBe("keep me");
    expect(leakDetected).toBe(true);
  });
});
