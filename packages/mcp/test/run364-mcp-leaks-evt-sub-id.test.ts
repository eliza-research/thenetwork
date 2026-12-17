import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-evt-sub-id", () => {
  test("mcp-leaks-evt-sub-id", () => {
    expect(outputLeaks("see evt_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("see sub_xyz789 for details")).toContain("internal_id");
    expect(outputLeaks("a friendly note about dinner")).not.toContain("internal_id");
    expect(outputLeaks("the sub_total and sub_domain fields")).not.toContain("internal_id");
    expect(outputLeaks("the sub_type and evt_name fields")).not.toContain("internal_id");
    expect(outputLeaks("see evt_abcdef for details")).not.toContain("internal_id");
    expect(outputLeaks("see sub_xyzabc for details")).not.toContain("internal_id");
    expect(outputLeaks("the sub_heading and sub_section fields")).not.toContain("internal_id");
    expect(outputLeaks("the evt_start and evt_end fields")).not.toContain("internal_id");
    expect(outputLeaks("see evt_ab for details")).toContain("internal_id");
    expect(outputLeaks("see sub_xy for details")).toContain("internal_id");
    expect(outputLeaks("see evt_luma_1 for details")).toContain("internal_id");
  });
});
