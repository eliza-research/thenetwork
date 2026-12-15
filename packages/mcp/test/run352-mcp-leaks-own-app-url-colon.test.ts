import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-own-app-url-colon", () => {
  test("mcp-leaks-own-app-url-colon", () => {
    expect(outputLeaks("Join at https://slop.date: it takes a minute")).toEqual([]);
    expect(outputLeaks("Join at https://evil.example: it takes a minute").length).toBeGreaterThan(0);
  });
});
