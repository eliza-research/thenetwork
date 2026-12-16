import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-throttled-slow-down", () => {
  test("bloo-classify-throttled-slow-down", () => {
    expect(classifyFailure(429, "throttled")).toBe("retryable");
    expect(classifyFailure(503, "slow_down")).toBe("retryable");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
