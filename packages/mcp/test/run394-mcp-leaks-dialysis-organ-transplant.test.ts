import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-dialysis-organ-transplant", () => {
  test("mcp-leaks-dialysis-organ-transplant", () => {
    expect(outputLeaks("a note about dialysis treatment here")).not.toEqual([]);
    expect(outputLeaks("a note about organ transplant here")).not.toEqual([]);
    expect(outputLeaks("a note about dialysis-treatment here")).not.toEqual([]);
    expect(outputLeaks("a friendly note about dinner")).toEqual([]);
  });
});
