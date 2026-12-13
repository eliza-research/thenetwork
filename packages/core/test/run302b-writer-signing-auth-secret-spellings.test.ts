import { describe, expect, test } from "vitest";
import { scrubTrajectoryValue } from "../src/trajectory/writer.ts";

describe("trajectory scrub signing/auth secret spellings", () => {
  test("signingSecret, auth_secret and signing-secret values are redacted", () => {
    const result = scrubTrajectoryValue({
      signingSecret: "secret-signing",
      auth_secret: "secret-auth",
      "signing-secret": "secret-header",
      "auth-secret": "secret-header2",
      note: "kept",
    });
    const text = JSON.stringify(result.value);
    expect(text).not.toContain("secret-");
    expect(text).toContain("kept");
    expect(result.leakDetected).toBe(true);
  });
});
