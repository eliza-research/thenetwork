import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-restraining-protective-order", () => {
  test("mcp-leaks-restraining-protective-order", () => {
    expect(outputLeaks("a note about restraining order here")).not.toEqual([]);
    expect(outputLeaks("a note about protective order here")).not.toEqual([]);
    expect(outputLeaks("a note about restraining-order here")).not.toEqual([]);
    expect(outputLeaks("a friendly note about dinner")).toEqual([]);
  });
});
