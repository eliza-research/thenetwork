import { describe, expect, test } from "vitest";
import { scrubTrajectoryValue } from "../src/trajectory/writer.ts";

describe("trajectory scrub signing key spellings", () => {
  test("signingKey, encryptionKey and client-key values are redacted", () => {
    const result = scrubTrajectoryValue({
      signingKey: "secret-signing",
      encryption_key: "secret-encryption",
      "client-key": "secret-client",
      clientKey: "secret-client-2",
      note: "kept",
    });
    const text = JSON.stringify(result.value);
    expect(text).not.toContain("secret-");
    expect(text).toContain("kept");
    expect(result.leakDetected).toBe(true);
  });
});
