import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-conversation-archived-thread-closed", () => {
  test("bloo-classify-conversation-archived-thread-closed", () => {
    expect(classifyFailure(400, "conversation_archived")).toBe("blocked");
    expect(classifyFailure(503, "thread_closed")).toBe("blocked");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
