import { describe, expect, test } from "vitest";
import { mergedFloors } from "../src/age.ts";

describe("plat-merged-floors-first-exact", () => {
  test("plat-merged-floors-first-exact", () => {
    const moved = { age: 17, at: 100, readings: null, firstExact: true } as never;
    const existing = { age: 18, at: 90, readings: null, firstExact: true } as never;
    expect(mergedFloors(moved, existing)).toMatchObject({ age: 17, firstExact: true });
    expect(mergedFloors(moved, { ...existing, firstExact: false } as never).firstExact).toBe(false);
  });
});
