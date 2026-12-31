import { describe, expect, test } from "vitest";
import { classifyFailure } from "../src/blooio/client.ts";

describe("classifyFailure provider code spellings", () => {
  test("a cased or padded conversation-limit code still waits for the recipient", () => {
    expect(classifyFailure(429, " Conversation_Awaiting_Reply ")).toBe("await_recipient");
    expect(classifyFailure(429, "CONVERSATION_STREAK_LIMIT")).toBe("await_recipient");
  });

  test("a cased number-block code still blocks, whatever the status", () => {
    expect(classifyFailure(400, "SAFETY_REPLY_ONLY")).toBe("blocked");
    expect(classifyFailure(400, " inbound_only_no_prior_inbound ")).toBe("blocked");
  });

  test("canonical and unknown codes are unchanged", () => {
    expect(classifyFailure(429, "conversation_awaiting_reply")).toBe("await_recipient");
    expect(classifyFailure(400, "validation_error")).toBe("invalid");
    expect(classifyFailure(503, undefined)).toBe("retryable");
  });
});
