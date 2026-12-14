import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-own-app-www-url", () => {
  test("mcp-leaks-own-app-www-url", () => {
    expect(outputLeaks("join us at https://www.peon.biz/join")).toEqual([]);
    expect(outputLeaks("join us at https://peon.biz/join")).toEqual([]); expect(outputLeaks("mail me at someone@example.com").length).toBeGreaterThan(0);
  });
});
