import { describe, expect, test } from "vitest";
import { scrubTrajectoryValue } from "../src/trajectory/writer.ts";

describe("trajectory scrub session/cookie/bearer secret spellings", () => {
  test("cannot be mutated through the export", () => {
    const result = scrubTrajectoryValue({
      sessionSecret: "secret-session",
      cookie_secret: "secret-cookie",
      "bearer-secret": "secret-bearer",
      "session-secret": "secret-header",
      note: "kept",
    });
    const text = JSON.stringify(result.value);
    expect(text).not.toContain("secret-");
    expect(text).toContain("kept");
    expect(result.leakDetected).toBe(true);
  });
});
