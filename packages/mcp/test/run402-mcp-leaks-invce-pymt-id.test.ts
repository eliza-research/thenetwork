import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-invce-pymt-id", () => {
  test("mcp-leaks-invce-pymt-id", () => {
    expect(outputLeaks("see invce_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("see pymt_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("a friendly note about dinner")).not.toContain("internal_id");
  });
});
