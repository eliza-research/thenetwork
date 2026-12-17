import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-content-too-long-message", () => {
  test("bloo-classify-content-too-long-message", () => {
    expect(classifyFailure(503, "content_too_long")).toBe("invalid");
    expect(classifyFailure(503, "message_too_long")).toBe("invalid");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
