import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-ship-track-id", () => {
  test("mcp-leaks-ship-track-id", () => {
    expect(outputLeaks("see ship_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("see track_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("a friendly note about dinner")).not.toContain("internal_id");
  });
});
