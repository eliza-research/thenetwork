import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-religious-political-affiliation", () => {
  test("mcp-leaks-religious-political-affiliation", () => {
    expect(outputLeaks("a note about religious affiliation here")).not.toEqual([]);
    expect(outputLeaks("a note about political affiliation here")).not.toEqual([]);
    expect(outputLeaks("a note about religious-affiliation here")).not.toEqual([]);
    expect(outputLeaks("a note about religious_affiliation here")).not.toEqual([]);
    expect(outputLeaks("a friendly note about dinner")).toEqual([]);
  });
});
