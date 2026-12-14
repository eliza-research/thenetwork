import { describe, expect, test } from "vitest";
import { classifyFailure } from "../src/blooio/client.ts";

describe("blooio-client-classify-code-case", () => {
  test("blooio-client-classify-code-case", () => {
    expect(classifyFailure(429, "Conversation_Awaiting_Reply")).toBe("await_recipient");
    expect(classifyFailure(403, " SAFETY_REPLY_ONLY ")).toBe("blocked");
    expect(classifyFailure(500, undefined)).toBe("retryable");
  });
});
