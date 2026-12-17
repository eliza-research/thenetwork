import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-sexual-harassment-abuse", () => {
  test("mcp-leaks-sexual-harassment-abuse", () => {
    expect(outputLeaks("a note about sexual harassment here")).not.toEqual([]);
    expect(outputLeaks("a note about domestic abuse here")).not.toEqual([]);
    expect(outputLeaks("a note about sexual-harassment here")).not.toEqual([]);
    expect(outputLeaks("a friendly note about dinner")).toEqual([]);
  });
});
