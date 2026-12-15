import { describe, expect, test } from "vitest";
import { classifyFailure } from "../src/blooio/client.ts";

describe("bloo-classify-padded-code", () => {
  test("bloo-classify-padded-code", () => {
    expect(classifyFailure(400, " conversation_awaiting_reply ")).toBe("await_recipient");
    expect(classifyFailure(400, " safety_reply_only ")).toBe("blocked");
    expect(classifyFailure(400, "unknown_code")).toBe("invalid");
  });
});
