import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-panic-attacks-anxiety", () => {
  test("mcp-leaks-panic-attacks-anxiety", () => {
    expect(outputLeaks("a note about panic attacks here")).not.toEqual([]);
    expect(outputLeaks("a note about social anxiety here")).not.toEqual([]);
    expect(outputLeaks("a note about panic-attacks here")).not.toEqual([]);
    expect(outputLeaks("a friendly note about dinner")).toEqual([]);
  });
});
