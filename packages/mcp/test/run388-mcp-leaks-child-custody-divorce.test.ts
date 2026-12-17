import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-child-custody-divorce", () => {
  test("mcp-leaks-child-custody-divorce", () => {
    expect(outputLeaks("a note about child custody dispute here")).not.toEqual([]);
    expect(outputLeaks("a note about divorce proceedings here")).not.toEqual([]);
    expect(outputLeaks("a note about child-custody-dispute here")).not.toEqual([]);
    expect(outputLeaks("a friendly note about dinner")).toEqual([]);
  });
});
