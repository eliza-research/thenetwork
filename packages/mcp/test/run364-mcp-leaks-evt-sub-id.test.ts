import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-evt-sub-id", () => {
  test("mcp-leaks-evt-sub-id", () => {
    expect(outputLeaks("see evt_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("see sub_xyz789 for details")).toContain("internal_id");
    expect(outputLeaks("a friendly note about dinner")).not.toContain("internal_id");
  });
});
