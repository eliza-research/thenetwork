import { describe, expect, test } from "vitest";
import { classifyFailure } from "../src/blooio/client.ts";

describe("classifyFailure code spellings", () => {
  test("a capitalised or hyphenated safety code still blocks", () => {
    expect(classifyFailure(400, "SAFETY_REPLY_ONLY")).toBe("blocked");
    expect(classifyFailure(400, "safety-reply-only")).toBe("blocked");
    expect(classifyFailure(400, "Conversation_Awaiting_Reply")).toBe("await_recipient");
    expect(classifyFailure(400, "unknown_code")).toBe("invalid");
  });
});
