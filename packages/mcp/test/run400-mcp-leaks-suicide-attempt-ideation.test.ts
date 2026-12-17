import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-suicide-attempt-ideation", () => {
  test("mcp-leaks-suicide-attempt-ideation", () => {
    expect(outputLeaks("a note about suicide attempt here")).not.toEqual([]);
    expect(outputLeaks("a note about suicidal ideation here")).not.toEqual([]);
    expect(outputLeaks("a note about suicide-attempt here")).not.toEqual([]);
    expect(outputLeaks("a note about suicide_attempt here")).not.toEqual([]);
    expect(outputLeaks("a friendly note about dinner")).toEqual([]);
  });
});
