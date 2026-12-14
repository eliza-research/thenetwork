import { describe, expect, test } from "vitest";
import { scrubTrajectoryValue } from "../src/trajectory/writer.ts";

describe("core-trajectory-scrub-sensitive-key-variants", () => {
  test("core-trajectory-scrub-sensitive-key-variants", () => {
    const out = scrubTrajectoryValue({ client_secret: "abc123", phone_number: 2125550102, note: "ok" });
    expect(out.value).toEqual({ client_secret: "[redacted]", phone_number: "[redacted]", note: "ok" });
    expect(out.leakDetected).toBe(true);
  });
});
