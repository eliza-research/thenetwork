import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-protective-custody-order", () => {
  test("mcp-leaks-protective-custody-order", () => {
    expect(outputLeaks("a note about protective custody here")).not.toEqual([]);
    expect(outputLeaks("a note about custody hearing here")).not.toEqual([]);
    expect(outputLeaks("a note about protective-custody here")).not.toEqual([]);
    expect(outputLeaks("a friendly note about dinner")).toEqual([]);
  });
});
