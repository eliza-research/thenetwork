import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-inv-doc-id", () => {
  test("mcp-leaks-inv-doc-id", () => {
    expect(outputLeaks("see inv_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("see doc_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("a friendly note about dinner")).not.toContain("internal_id");
  });
});
