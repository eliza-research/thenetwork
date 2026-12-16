import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-msg-conv-id", () => {
  test("mcp-leaks-msg-conv-id", () => {
    expect(outputLeaks("see msg_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("see conv_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("a friendly note about dinner")).not.toContain("internal_id");
  });
});
