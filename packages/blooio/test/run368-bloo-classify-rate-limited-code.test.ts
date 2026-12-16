import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-rate-limited-code", () => {
  test("bloo-classify-rate-limited-code", () => {
    expect(classifyFailure(400, "rate_limited")).toBe("blocked");
    expect(classifyFailure(400, "too_many_requests")).toBe("blocked");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
    expect(classifyFailure(429, "rate_limited", 5000)).toBe("retryable");
    expect(classifyFailure(503, "rate_limited")).toBe("retryable");
    expect(classifyFailure(429, "rate_limited")).toBe("blocked");
  });
});
