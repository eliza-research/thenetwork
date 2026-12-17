import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-immigration-deportation", () => {
  test("mcp-leaks-immigration-deportation", () => {
    expect(outputLeaks("a note about immigration status here")).not.toEqual([]);
    expect(outputLeaks("a note about deportation order here")).not.toEqual([]);
    expect(outputLeaks("a note about immigration-status here")).not.toEqual([]);
    expect(outputLeaks("a friendly note about dinner")).toEqual([]);
  });
});
