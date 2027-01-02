import { describe, expect, test } from "vitest";
import { scrubTrajectoryValue } from "../src/pii.ts";

describe("scrubTrajectoryValue sensitive key spellings", () => {
  test("redacts camelCase and kebab-case spellings of sensitive keys", () => {
    const r = scrubTrajectoryValue({
      accessToken: "opaquevalue123",
      refreshToken: "opaquevalue456",
      "api-key": "opaquevalue789",
      nested: { access_token: "opaquevalue000" },
    });
    expect(r.value).toEqual({
      accessToken: "[redacted]",
      refreshToken: "[redacted]",
      "api-key": "[redacted]",
      nested: { access_token: "[redacted]" },
    });
    expect(r.leakDetected).toBe(true);
  });

  test("keeps non-sensitive keys that merely contain a sensitive word", () => {
    const r = scrubTrajectoryValue({ tokenCount: 42, note: "hello" });
    expect(r.value).toEqual({ tokenCount: 42, note: "hello" });
  });
});
