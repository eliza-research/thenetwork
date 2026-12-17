import { describe, expect, test } from "vitest";
import { classifyFailure } from "../src/blooio/client.ts";

describe("bloo-classify-daily-monthly-cap", () => {
  test("bloo-classify-daily-monthly-cap", () => {
    expect(classifyFailure(400, "daily_cap_reached")).toBe("retryable");
    expect(classifyFailure(503, "monthly_cap_reached")).toBe("retryable");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
    expect(classifyFailure(429, "daily_cap_reached")).toBe("retryable"); expect(classifyFailure(403, "safety_blocked")).toBe("blocked");
  });
});
