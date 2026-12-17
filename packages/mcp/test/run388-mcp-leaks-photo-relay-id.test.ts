import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-photo-relay-id", () => {
  test("mcp-leaks-photo-relay-id", () => {
    expect(outputLeaks("see photo_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("see relay_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("a friendly note about dinner")).not.toContain("internal_id");
  });
});
