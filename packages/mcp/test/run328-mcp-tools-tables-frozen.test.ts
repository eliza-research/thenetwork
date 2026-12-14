import { describe, expect, test } from "vitest";
import { TOOL_NAMES } from "../src/tools.ts";

describe("mcp-tools-tables-frozen", () => {
  test("mcp-tools-tables-frozen", () => {
    expect(Object.isFrozen(TOOL_NAMES)).toBe(true); expect(() => { (TOOL_NAMES as unknown as string[]).push("admin"); }).toThrow();
    expect(TOOL_NAMES).toContain("prepare_signup");
  });
});
