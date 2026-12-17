import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-device-token-stale-rotated", () => {
  test("bloo-classify-device-token-stale-rotated", () => {
    expect(classifyFailure(400, "device_token_stale")).toBe("retryable");
    expect(classifyFailure(503, "push_token_rotated")).toBe("retryable");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
