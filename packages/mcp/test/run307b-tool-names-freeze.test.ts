import { describe, expect, test } from "vitest";
import { CANONICAL_RED_LINES, TOOL_NAMES, TOOL_SCOPE } from "../src/tools.ts";

describe("tool names/red lines/scopes", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(TOOL_NAMES)).toBe(true);
    expect(Object.isFrozen(CANONICAL_RED_LINES)).toBe(true);
    expect(Object.isFrozen(TOOL_SCOPE)).toBe(true);
  });
});
