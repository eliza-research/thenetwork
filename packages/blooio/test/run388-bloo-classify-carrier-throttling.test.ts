import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-carrier-throttling", () => {
  test("bloo-classify-carrier-throttling", () => {
    expect(classifyFailure(400, "carrier_throttling")).toBe("retryable");
    expect(classifyFailure(503, "throttled_by_carrier")).toBe("retryable");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
