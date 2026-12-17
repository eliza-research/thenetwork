import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-sexual-assault-rape-crisis", () => {
  test("mcp-leaks-sexual-assault-rape-crisis", () => {
    expect(outputLeaks("a note about sexual assault here")).toHaveLength(1);
    expect(outputLeaks("a note about rape crisis here")).not.toEqual([]);
    expect(outputLeaks("a note about sexual-assault here")).not.toEqual([]);
    expect(outputLeaks("a note about sexual_assault here")).not.toEqual([]);
    expect(outputLeaks("a friendly note about dinner")).toEqual([]);
  });
});
