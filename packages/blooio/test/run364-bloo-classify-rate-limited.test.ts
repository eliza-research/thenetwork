import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, BlooioClient } from "../src/blooio/client.ts";

describe("bloo-classify-rate-limited", () => {
  test("bloo-classify-rate-limited", () => {
    expect(classifyFailure(429, "rate_limited")).toBe("retryable");
    expect(classifyFailure(400, "too_many_requests")).toBe("retryable");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
