import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-mem-lease-id", () => {
  test("mcp-leaks-mem-lease-id", () => {
    expect(outputLeaks("see membr_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("see lease_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("a friendly note about dinner")).not.toContain("internal_id");
  });
});
