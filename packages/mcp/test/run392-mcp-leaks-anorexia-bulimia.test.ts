import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-anorexia-bulimia", () => {
  test("mcp-leaks-anorexia-bulimia", () => {
    expect(outputLeaks("a note about anorexia nervosa here")).not.toEqual([]);
    expect(outputLeaks("a note about bulimia nervosa here")).not.toEqual([]);
    expect(outputLeaks("a note about anorexia-nervosa here")).not.toEqual([]);
    expect(outputLeaks("a friendly note about dinner")).toEqual([]);
  });
});
