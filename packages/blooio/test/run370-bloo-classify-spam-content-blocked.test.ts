import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-spam-content-blocked", () => {
  test("bloo-classify-spam-content-blocked", () => {
    expect(classifyFailure(400, "spam_detected")).toBe("blocked");
    expect(classifyFailure(400, "content_blocked")).toBe("blocked");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
