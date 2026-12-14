import { describe, expect, test } from "vitest";
import { scrubTrajectoryValue } from "../src/trajectory/writer.ts";

describe("trajectory scrub app/shared/device secret spellings", () => {
  test("cannot be mutated through the export", () => {
    const result = scrubTrajectoryValue({
      appSecret: "secret-app",
      shared_secret: "secret-shared",
      "device-secret": "secret-device",
      note: "kept",
    });
    const text = JSON.stringify(result.value);
    expect(text).not.toContain("secret-");
    expect(text).toContain("kept");
  });
});
