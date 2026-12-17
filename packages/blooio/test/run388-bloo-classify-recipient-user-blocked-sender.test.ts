import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-recipient-user-blocked-sender", () => {
  test("bloo-classify-recipient-user-blocked-sender", () => {
    expect(classifyFailure(400, "recipient_blocked_sender")).toBe("blocked");
    expect(classifyFailure(503, "user_blocked_sender")).toBe("blocked");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
