import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-stale-message-too-old", () => {
  test("bloo-classify-stale-message-too-old", () => {
    expect(classifyFailure(503, "message_too_old")).toBe("invalid");
    expect(classifyFailure(503, "stale_message")).toBe("invalid");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
