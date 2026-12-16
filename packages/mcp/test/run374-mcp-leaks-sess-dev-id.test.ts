import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-sess-dev-id", () => {
  test("mcp-leaks-sess-dev-id", () => {
    expect(outputLeaks("see sess_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("see dev_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("a friendly note about dinner")).not.toContain("internal_id");
  });
});
