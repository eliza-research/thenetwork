import { describe, expect, test } from "vitest";
import { scrubTrajectoryValue } from "../src/trajectory/writer.ts";

describe("trajectory scrub key spellings", () => {
  test("sessionKey, authKey, api-token and access-key-id values are redacted", () => {
    const result = scrubTrajectoryValue({
      sessionKey: "secret-session",
      auth_key: "secret-auth",
      "api-token": "secret-api",
      "access-key-id": "secret-access",
      access_key_id: "secret-access-2",
      note: "kept",
    });
    const text = JSON.stringify(result.value);
    expect(text).not.toContain("secret-");
    expect(text).toContain("kept");
    expect(result.leakDetected).toBe(true);
  });
});
