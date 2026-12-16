import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-sched-rem-id", () => {
  test("mcp-leaks-sched-rem-id", () => {
    expect(outputLeaks("see sched_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("see rem_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("a friendly note about dinner")).not.toContain("internal_id");
  });
});
