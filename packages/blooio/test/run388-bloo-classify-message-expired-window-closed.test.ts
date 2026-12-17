import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-message-expired-window-closed", () => {
  test("bloo-classify-message-expired-window-closed", () => {
    expect(classifyFailure(503, "message_expired")).toBe("invalid");
    expect(classifyFailure(503, "delivery_window_closed")).toBe("invalid");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
