import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-sub-cus-id", () => {
  test("mcp-leaks-sub-cus-id", () => {
    expect(outputLeaks("see sub_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("see cus_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("a friendly note about dinner")).not.toContain("internal_id");
  });
});
