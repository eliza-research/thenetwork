import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-conversation-cooldown-quiet", () => {
  test("bloo-classify-conversation-cooldown-quiet", () => {
    expect(classifyFailure(400, "conversation_cooldown")).toBe("await_recipient");
    expect(classifyFailure(503, "recipient_quiet_hours")).toBe("await_recipient");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
