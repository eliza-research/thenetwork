import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-rate-limit-codes", () => {
  test("bloo-classify-rate-limit-codes", () => {
    expect(classifyFailure(429, "rate_limit_exceeded")).toBe("retryable");
    expect(classifyFailure(503, "too_many_requests")).toBe("retryable");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
