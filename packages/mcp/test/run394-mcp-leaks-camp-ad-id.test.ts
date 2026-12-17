import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-camp-ad-id", () => {
  test("mcp-leaks-camp-ad-id", () => {
    expect(outputLeaks("see camp_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("see ad_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("a friendly note about dinner")).not.toContain("internal_id");
    expect(outputLeaks("an ad_hoc approach")).not.toContain("internal_id");
    expect(outputLeaks("see the camp_site listing")).not.toContain("internal_id");
    expect(outputLeaks("ad_blocker enabled")).not.toContain("internal_id");
    expect(outputLeaks("see camp_9f2 for details")).toContain("internal_id");
  });
});
