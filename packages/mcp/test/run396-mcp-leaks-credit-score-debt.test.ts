import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-credit-score-debt", () => {
  test("mcp-leaks-credit-score-debt", () => {
    expect(outputLeaks("a note about credit score here")).not.toEqual([]);
    expect(outputLeaks("a note about outstanding debt here")).not.toEqual([]);
    expect(outputLeaks("a note about credit-score here")).not.toEqual([]);
    expect(outputLeaks("a friendly note about dinner")).toEqual([]);
  });
});
