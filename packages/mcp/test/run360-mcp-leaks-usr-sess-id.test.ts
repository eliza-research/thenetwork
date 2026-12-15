import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-usr-sess-id", () => {
  test("mcp-leaks-usr-sess-id", () => {
    expect(outputLeaks("the member usr_abc123 joined on Friday")).toContain("internal_id");
    expect(outputLeaks("session sess_xyz789 is still open")).toContain("internal_id");
    expect(outputLeaks("a friendly dinner on Friday evening")).toEqual([]);
  });
});
