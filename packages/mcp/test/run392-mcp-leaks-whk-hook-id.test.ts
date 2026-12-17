import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-whk-hook-id", () => {
  test("mcp-leaks-whk-hook-id", () => {
    expect(outputLeaks("see whk_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("see hook_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("a friendly note about dinner")).not.toContain("internal_id");
  });
});
