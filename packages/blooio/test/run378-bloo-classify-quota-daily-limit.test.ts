import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-quota-daily-limit", () => {
  test("bloo-classify-quota-daily-limit", () => {
    expect(classifyFailure(429, "quota_exceeded")).toBe("retryable");
    expect(classifyFailure(503, "daily_limit_reached")).toBe("retryable");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
