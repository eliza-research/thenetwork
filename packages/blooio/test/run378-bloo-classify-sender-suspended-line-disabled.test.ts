import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-sender-suspended-line-disabled", () => {
  test("bloo-classify-sender-suspended-line-disabled", () => {
    expect(classifyFailure(400, "sender_suspended")).toBe("blocked");
    expect(classifyFailure(503, "line_disabled")).toBe("blocked");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
