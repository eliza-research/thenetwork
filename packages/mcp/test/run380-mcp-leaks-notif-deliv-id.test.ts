import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-notif-deliv-id", () => {
  test("mcp-leaks-notif-deliv-id", () => {
    expect(outputLeaks("see notif_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("see deliv_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("a friendly note about dinner")).not.toContain("internal_id");
  });
});
