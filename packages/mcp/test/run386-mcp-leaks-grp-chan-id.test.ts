import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-grp-chan-id", () => {
  test("mcp-leaks-grp-chan-id", () => {
    expect(outputLeaks("see grp_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("see chan_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("a friendly note about dinner")).not.toContain("internal_id");
  });
});
