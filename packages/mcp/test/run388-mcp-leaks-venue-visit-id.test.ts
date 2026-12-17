import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-venue-visit-id", () => {
  test("mcp-leaks-venue-visit-id", () => {
    expect(outputLeaks("see venue_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("see visit_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("a friendly note about dinner")).not.toContain("internal_id");
  });
});
