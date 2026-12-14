import { describe, expect, test } from "vitest";
import { gini } from "../src/stats.ts";

describe("core-gini-nonarray", () => {
  test("core-gini-nonarray", () => {
    expect(gini("123" as never)).toBe(0); expect(gini(null as never)).toBe(0); expect(gini(undefined as never)).toBe(0);
    expect(gini([])).toBe(0); expect(gini([1, 1, 1])).toBe(0); expect(gini([0, 10])).toBeCloseTo(0.5);
  });
});
