import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-slot-book-id", () => {
  test("mcp-leaks-slot-book-id", () => {
    expect(outputLeaks("see slot_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("see book_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("a friendly note about dinner")).not.toContain("internal_id");
  });
});
