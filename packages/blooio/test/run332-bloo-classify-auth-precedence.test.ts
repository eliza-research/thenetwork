import { describe, expect, test } from "vitest";
import { classifyFailure } from "../src/blooio/client.ts";

describe("bloo-classify-auth-precedence", () => {
  test("bloo-classify-auth-precedence", () => {
    expect(classifyFailure(401, "conversation_awaiting_reply")).toBe("auth"); expect(classifyFailure(401, "safety_reply_only")).toBe("auth");
    expect(classifyFailure(429, "conversation_awaiting_reply")).toBe("await_recipient"); expect(classifyFailure(401, undefined)).toBe("auth");
  });
});
