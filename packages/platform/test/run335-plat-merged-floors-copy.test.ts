import { describe, expect, test } from "vitest";
import { mergedFloors } from "../src/age.ts";

describe("plat-merged-floors-copy", () => {
  test("plat-merged-floors-copy", () => {
    const moved = { age: 30, at: 100, readings: null, firstExact: false } as never;
    const merged = mergedFloors(moved, undefined); merged.age = 12;
    expect((moved as { age: number }).age).toBe(30); expect(merged.at).toBe(100);
  });
});
