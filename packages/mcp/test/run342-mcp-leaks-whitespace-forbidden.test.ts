import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-whitespace-forbidden", () => {
  test("mcp-leaks-whitespace-forbidden", () => {
    expect(outputLeaks("hello there friend", { forbidden: [" "] })).toEqual([]);
    expect(outputLeaks("the code is hunter2 ok", { forbidden: [" hunter2 "] }).length).toBeGreaterThan(0);
    expect(outputLeaks("hello\u200Bworld", { forbidden: ["\u200B"] })).toEqual([]);
    expect(outputLeaks("a\u2060b", { forbidden: [" \u2060 "] })).toEqual([]);
  });
});
