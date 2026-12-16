import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-sess-conv-id", () => {
  test("mcp-leaks-sess-conv-id", () => {
    expect(outputLeaks("see sess_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("see conv_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("a friendly note about dinner")).not.toContain("internal_id");
  });
});
