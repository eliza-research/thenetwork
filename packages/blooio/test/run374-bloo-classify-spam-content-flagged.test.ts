import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-spam-content-flagged", () => {
  test("bloo-classify-spam-content-flagged", () => {
    expect(classifyFailure(400, "spam_detected")).toBe("blocked");
    expect(classifyFailure(503, "content_flagged")).toBe("blocked");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
