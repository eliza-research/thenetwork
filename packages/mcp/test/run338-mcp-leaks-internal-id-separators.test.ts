import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-internal-id-separators", () => {
  test("mcp-leaks-internal-id-separators", () => {
    expect(outputLeaks("see mem.abc123 today")).toContain("internal_id");
    expect(outputLeaks("see grant:abc123 today")).toContain("internal_id");
    expect(outputLeaks("see opp/abc123 today")).toContain("internal_id");
    expect(outputLeaks("see you at the member dinner")).not.toContain("internal_id");
    expect(outputLeaks("my ex-girlfriend called")).not.toContain("internal_id"); expect(outputLeaks("a plan-ahead note")).not.toContain("internal_id"); expect(outputLeaks("ph-balanced soap")).not.toContain("internal_id"); expect(outputLeaks("gig-economy work")).not.toContain("internal_id");
  });
});
