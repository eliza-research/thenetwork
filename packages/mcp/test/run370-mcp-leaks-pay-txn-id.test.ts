import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-pay-txn-id", () => {
  test("mcp-leaks-pay-txn-id", () => {
    expect(outputLeaks("see pay_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("see txn_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("a friendly note about dinner")).not.toContain("internal_id");
  });
});
