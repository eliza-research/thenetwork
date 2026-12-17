import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-cust-ord-id", () => {
  test("mcp-leaks-cust-ord-id", () => {
    expect(outputLeaks("see cust_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("see ord_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("a friendly note about dinner")).not.toContain("internal_id");
  });
});
