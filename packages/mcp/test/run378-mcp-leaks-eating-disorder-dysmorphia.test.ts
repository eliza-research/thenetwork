import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-eating-disorder-dysmorphia", () => {
  test("mcp-leaks-eating-disorder-dysmorphia", () => {
    expect(outputLeaks("a note about eating disorder here")).not.toEqual([]);
    expect(outputLeaks("a note about body dysmorphia here")).not.toEqual([]);
    expect(outputLeaks("a note about eating-disorder here")).not.toEqual([]);
    expect(outputLeaks("a friendly note about dinner")).toEqual([]);
    expect(outputLeaks("a note about body-dysmorphia here")).not.toEqual([]);
    expect(outputLeaks("a note about eating_disorder here")).not.toEqual([]);
    expect(outputLeaks("a note about body_dysmorphia here")).not.toEqual([]);
  });
});
