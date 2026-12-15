import { describe, expect, test } from "vitest";
import { classifyFailure } from "../src/blooio/client.ts";

describe("bloo-classify-hyphenated-code", () => {
  test("bloo-classify-hyphenated-code", () => {
    expect(classifyFailure(400, "conversation-awaiting-reply")).toBe("await_recipient");
    expect(classifyFailure(400, "safety-reply-only")).toBe("blocked");
    expect(classifyFailure(400, "bad_recipient")).toBe("invalid");
  });
});
