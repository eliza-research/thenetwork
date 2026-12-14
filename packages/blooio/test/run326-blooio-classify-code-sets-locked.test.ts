import { describe, expect, test } from "vitest";
import { classifyFailure, CONVERSATION_WAIT_CODES, NUMBER_BLOCK_CODES } from "../src/blooio/client.ts";

describe("blooio-classify-code-sets-locked", () => {
  test("blooio-classify-code-sets-locked", () => {
    expect(() => (NUMBER_BLOCK_CODES as Set<string>).delete("safety_account_review")).toThrow(); expect(classifyFailure(400, "safety_account_review")).toBe("blocked");
    expect(() => (CONVERSATION_WAIT_CODES as Set<string>).add("made_up_code")).toThrow(); expect(classifyFailure(400, "conversation_awaiting_reply")).toBe("await_recipient");
  });
});
