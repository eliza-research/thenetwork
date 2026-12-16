import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-rec-msg-id", () => {
  test("mcp-leaks-rec-msg-id", () => {
    expect(outputLeaks("the recommendation rec_abc123 was shown on Friday")).toContain("internal_id");
    expect(outputLeaks("message msg_xyz789 is still unread")).toContain("internal_id");
    expect(outputLeaks("a friendly dinner on Friday evening")).toEqual([]);
  });
});
