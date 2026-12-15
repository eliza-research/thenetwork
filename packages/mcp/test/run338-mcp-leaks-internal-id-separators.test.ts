import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-internal-id-separators", () => {
  test("mcp-leaks-internal-id-separators", () => {
    expect(outputLeaks("see mem.abc123 today")).toContain("internal_id");
    expect(outputLeaks("see grant:abc123 today")).toContain("internal_id");
    expect(outputLeaks("see opp/abc123 today")).toContain("internal_id");
    expect(outputLeaks("see you at the member dinner")).not.toContain("internal_id");
  });
});
