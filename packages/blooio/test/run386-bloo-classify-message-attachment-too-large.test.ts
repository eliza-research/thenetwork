import { describe, expect, test } from "vitest";
import { classifyFailure } from "../src/blooio/client.ts";

describe("bloo-classify-message-attachment-too-large", () => {
  test("bloo-classify-message-attachment-too-large", () => {
    expect(classifyFailure(503, "message_too_long")).toBe("invalid");
    expect(classifyFailure(503, "attachment_too_large")).toBe("invalid");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
    expect(classifyFailure(503, "no_active_number")).toBe("retryable"); expect(classifyFailure(429, undefined)).toBe("blocked");
  });
});
