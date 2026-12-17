import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-bkg-rsv-id", () => {
  test("mcp-leaks-bkg-rsv-id", () => {
    expect(outputLeaks("see bkg_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("see rsv_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("a friendly note about dinner")).not.toContain("internal_id");
  });
});
