import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-acct-pay-id", () => {
  test("mcp-leaks-acct-pay-id", () => {
    expect(outputLeaks("see acct_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("see pay_xyz789 for details")).toContain("internal_id");
    expect(outputLeaks("a friendly note about dinner")).not.toContain("internal_id");
    expect(outputLeaks("the pay_day and pay_rate fields")).not.toContain("internal_id");
    expect(outputLeaks("the acct_name field")).not.toContain("internal_id");
    expect(outputLeaks("the prepay_2024 and repay_loan2 fields")).not.toContain("internal_id");
    expect(outputLeaks("the overpay_3 and xacct_abc123 fields")).not.toContain("internal_id");
    expect(outputLeaks("see acct_abcdef for details")).toContain("internal_id");
    expect(outputLeaks("see pay_xyzabc for details")).toContain("internal_id");
    expect(outputLeaks("the pay_period field")).toContain("internal_id");
  });
});
