import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-post-cmnt-id", () => {
  test("mcp-leaks-post-cmnt-id", () => {
    expect(outputLeaks("see post_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("see cmnt_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("a friendly note about dinner")).not.toContain("internal_id");
  });
});
