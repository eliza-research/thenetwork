import { describe, expect, test } from "vitest";
import { mergedFloors } from "../src/age.ts";

describe("merged-floors-aliasing", () => {
  test("merged-floors-aliasing", () => {
    const moved = { age: 17, at: 1000, readings: { statedAge: 17 }, firstExact: true } as never;
    const out = mergedFloors(moved, undefined);
    out.age = 21; (out.readings as { statedAge: number }).statedAge = 21;
    expect((moved as { age: number }).age).toBe(17);
    expect(mergedFloors(moved, moved).age).toBe(17);
  });
});
