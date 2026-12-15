import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-allow-whitespace", () => {
  test("mcp-leaks-allow-whitespace", () => {
    expect(outputLeaks("call me at 555 123 4567", { allow: ["  "] }).length).toBeGreaterThan(0);
    expect(outputLeaks("the chess club meets weekly", { allow: ["  "] })).toEqual([]);
    expect(outputLeaks("write sam@gmail.com today", { allow: [" gmail "] }).length).toBeGreaterThan(0);
    expect(outputLeaks("the gmail outage", { allow: [" gmail "] })).toEqual([]);
  });
});
