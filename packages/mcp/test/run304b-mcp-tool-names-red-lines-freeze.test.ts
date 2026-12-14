import { describe, expect, test } from "vitest";
import { CANONICAL_RED_LINES, TOOL_NAMES } from "../src/tools.ts";

describe("mcp tool names/red lines freeze", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(TOOL_NAMES)).toBe(true);
    expect(Object.isFrozen(CANONICAL_RED_LINES)).toBe(true);
    expect(() => (TOOL_NAMES as unknown as string[]).push("admin")).toThrow();
    expect(TOOL_NAMES).toContain("app_info");
    expect(CANONICAL_RED_LINES).toContain("severe_allergen");
  });
});
