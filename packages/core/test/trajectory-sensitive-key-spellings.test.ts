import { describe, expect, test } from "vitest";
import { scrubTrajectoryValue } from "../src/pii.ts";

describe("scrubTrajectoryValue sensitive key spellings", () => {
  test("camelCase OAuth token keys are redacted like their snake_case forms", () => {
    const out = scrubTrajectoryValue({
      oauth: { accessToken: "opaque-access-value", refreshToken: "opaque-refresh-value" },
    });
    expect(out.value).toEqual({
      oauth: { accessToken: "[redacted]", refreshToken: "[redacted]" },
    });
    expect(out.leakDetected).toBe(true);
  });

  test("a padded sensitive key is redacted, and unrelated keys still pass", () => {
    const out = scrubTrajectoryValue({
      " Authorization ": "Bearer opaque-value",
      note: "keep me",
      tokenCount: 3,
    });
    expect(out.value).toEqual({
      " Authorization ": "[redacted]",
      note: "keep me",
      tokenCount: 3,
    });
    expect(out.leakDetected).toBe(true);
  });
});
