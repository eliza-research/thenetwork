import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-nonstring-forbidden", () => {
  test("mcp-leaks-nonstring-forbidden", () => {
    expect(outputLeaks("hello there", { forbidden: [42 as never] })).toEqual([]);
    expect(outputLeaks("the secretword here", { forbidden: ["secretword"] }).length).toBeGreaterThan(0);
  });
  test("run349 follow-up", () => {
    expect(outputLeaks("the secretword here", { forbidden: "secretword" as never }).length).toBeGreaterThan(0);
    expect(outputLeaks("hello there", { facts: "hello" as never, allow: "hello" as never })).toEqual([]);
  });
});
