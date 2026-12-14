import { describe, expect, test } from "vitest";
import { mergedFloors } from "../src/age.ts";

describe("plat-merged-floors-copy", () => {
  test("plat-merged-floors-copy", () => {
    const moved = { age: 30, at: 100, readings: null, firstExact: false } as never;
    const merged = mergedFloors(moved, undefined); merged.age = 12;
    expect((moved as { age: number }).age).toBe(30); expect(merged.at).toBe(100); { const moved2 = { age: 30, at: 100, readings: { lower: 1, upper: 2, youngest: 3 }, firstExact: false } as never; const merged2 = mergedFloors(moved2, undefined); (merged2.readings as { youngest: number }).youngest = 99; expect((moved2 as { readings: { youngest: number } }).readings.youngest).toBe(3); }
  });
});
