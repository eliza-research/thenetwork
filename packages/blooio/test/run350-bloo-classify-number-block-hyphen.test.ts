import { describe, expect, test } from "vitest";
import { classifyFailure } from "../src/blooio/client.ts";

describe("bloo-classify-number-block-hyphen", () => {
  test("bloo-classify-number-block-hyphen", () => {
    expect(classifyFailure(400, "safety-reply-only")).toBe("blocked");
    expect(classifyFailure(403, "safety_reply_only")).toBe("blocked");
    expect(classifyFailure(400, "bad-request")).toBe("invalid");
  });
});
