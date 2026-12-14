import { describe, expect, test } from "vitest";
import { scrubTrajectoryValue } from "../src/trajectory/writer.ts";

describe("trajectory scrub storage/encryption/master secret spellings", () => {
  test("cannot be mutated through the export", () => {
    const result = scrubTrajectoryValue({
      storageSecret: "secret-storage",
      encryption_secret: "secret-encryption",
      "master-secret": "secret-master",
      note: "kept",
    });
    const text = JSON.stringify(result.value);
    expect(text).not.toContain("secret-");
    expect(text).toContain("kept");
  });
});
