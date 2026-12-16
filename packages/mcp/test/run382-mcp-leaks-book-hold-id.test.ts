import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-book-hold-id", () => {
  test("mcp-leaks-book-hold-id", () => {
    expect(outputLeaks("see book_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("see hold_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("a friendly note about dinner")).not.toContain("internal_id");
    expect(outputLeaks("event_type:book_club")).not.toContain("internal_id");
    expect(outputLeaks("a book_club for readers")).not.toContain("internal_id");
    expect(outputLeaks("hold on a moment")).not.toContain("internal_id");
  });
});
