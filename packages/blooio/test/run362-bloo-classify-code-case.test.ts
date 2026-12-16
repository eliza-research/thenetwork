import { describe, expect, test } from "vitest";
import { classifyFailure } from "../src/blooio/client.ts";

describe("bloo-classify-code-case", () => {
  test("bloo-classify-code-case", () => {
    expect(classifyFailure(400, "CONVERSATION_AWAITING_REPLY")).toBe("await_recipient");
    expect(classifyFailure(400, "Safety-Reply-Only")).toBe("blocked");
    expect(classifyFailure(400, "something_else")).toBe("invalid");
  });
});
