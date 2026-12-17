import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-eviction-foreclosure-notice", () => {
  test("mcp-leaks-eviction-foreclosure-notice", () => {
    expect(outputLeaks("a note about eviction notice here")).not.toEqual([]);
    expect(outputLeaks("a note about foreclosure notice here")).not.toEqual([]);
    expect(outputLeaks("a note about eviction-notice here")).not.toEqual([]);
    expect(outputLeaks("a friendly note about dinner")).toEqual([]);
  });
});
