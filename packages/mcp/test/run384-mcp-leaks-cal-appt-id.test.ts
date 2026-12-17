import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-cal-appt-id", () => {
  test("mcp-leaks-cal-appt-id", () => {
    expect(outputLeaks("see cal_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("see appt_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("a friendly note about dinner")).not.toContain("internal_id");
  });
});
