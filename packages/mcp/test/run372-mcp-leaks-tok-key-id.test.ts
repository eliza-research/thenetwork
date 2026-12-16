import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-tok-key-id", () => {
  test("mcp-leaks-tok-key-id", () => {
    expect(outputLeaks("see tok_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("see key_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("a friendly note about dinner")).not.toContain("internal_id");
    expect(outputLeaks("a monkey_business note")).not.toContain("internal_id");
    expect(outputLeaks("see keyboard_abc123 for details")).not.toContain("internal_id");
  });
});
