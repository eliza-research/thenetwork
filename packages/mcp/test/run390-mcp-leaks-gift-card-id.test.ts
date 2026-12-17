import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-gift-card-id", () => {
  test("mcp-leaks-gift-card-id", () => {
    expect(outputLeaks("see gift_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("see card_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("a friendly note about dinner")).not.toContain("internal_id");
  });
});
