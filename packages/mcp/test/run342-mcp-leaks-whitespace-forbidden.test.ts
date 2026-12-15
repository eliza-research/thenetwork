import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-whitespace-forbidden", () => {
  test("mcp-leaks-whitespace-forbidden", () => {
    expect(outputLeaks("hello there friend", { forbidden: [" "] })).toEqual([]);
    expect(outputLeaks("the code is hunter2 ok", { forbidden: [" hunter2 "] }).length).toBeGreaterThan(0);
  });
});
