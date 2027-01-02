import { describe, expect, test } from "vitest";
import { scrubTrajectoryValue } from "../src/pii.ts";

describe("scrubTrajectoryValue sensitive key spellings", () => {
  test("variant spellings of sensitive keys are redacted, numeric values included", () => {
    for (const [key, value] of [
      ["phoneNumber", 12125550101],
      ["userPhone", 2125550101],
      ["emailAddress", "sam@example.com"],
      ["authToken", "abc123"],
      ["client_secret", "abc123"],
      ["x-api-key", "abc123"],
      ["set-cookie", "session=abc"],
      ["memberBirthDate", "1990-01-02"],
    ] as const) {
      const r = scrubTrajectoryValue({ [key]: value });
      expect(r.value).toEqual({ [key]: "[redacted]" });
      expect(r.leakDetected).toBe(true);
    }
  });
  test("exact sensitive keys still redact and ordinary fields are kept", () => {
    expect(scrubTrajectoryValue({ phone: "+12125550101" }).value).toEqual({ phone: "[redacted]" });
    const keep = scrubTrajectoryValue({ city: "nyc", count: 3, ts: 1767225600000, note: "hello" });
    expect(keep.value).toEqual({ city: "nyc", count: 3, ts: 1767225600000, note: "hello" });
    expect(keep.leakDetected).toBe(false);
  });
});
