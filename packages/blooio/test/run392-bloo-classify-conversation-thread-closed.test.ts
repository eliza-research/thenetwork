import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-conversation-thread-closed", () => {
  test("bloo-classify-conversation-thread-closed", () => {
    expect(classifyFailure(400, "conversation_closed")).toBe("await_recipient");
    expect(classifyFailure(503, "thread_closed")).toBe("await_recipient");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
