import { describe, expect, test } from "vitest";
import { scrubTrajectoryValue } from "../src/trajectory/writer.ts";

describe("trajectory scrub webhook/jwt/refresh secret spellings", () => {
  test("webhookSecret, jwt_secret and refresh-secret values are redacted", () => {
    const result = scrubTrajectoryValue({
      webhookSecret: "secret-webhook",
      jwt_secret: "secret-jwt",
      "refresh-secret": "secret-refresh",
      "webhook-secret": "secret-header",
      note: "kept",
    });
    const text = JSON.stringify(result.value);
    expect(text).not.toContain("secret-");
    expect(text).toContain("kept");
    expect(result.leakDetected).toBe(true);
  });
});
