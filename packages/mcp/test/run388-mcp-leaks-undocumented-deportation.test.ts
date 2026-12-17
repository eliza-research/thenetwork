import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-undocumented-deportation", () => {
  test("mcp-leaks-undocumented-deportation", () => {
    expect(outputLeaks("a note about undocumented status here")).not.toEqual([]);
    expect(outputLeaks("a note about deportation order here")).not.toEqual([]);
    expect(outputLeaks("a note about undocumented-status here")).not.toEqual([]);
    expect(outputLeaks("a friendly note about dinner")).toEqual([]);
  });
});
