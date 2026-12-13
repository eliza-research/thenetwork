import { describe, expect, it } from "vitest";
import { maskOf, numbersOf } from "../src/photo-relay.ts";
describe("photo slot masks", () => {
  it("out-of-range slots do not wrap onto real slots", () => {
    expect(maskOf([1, 33, 0, -1, 1.5, Number.NaN])).toBe(1);
    expect(numbersOf(1, 33)).toEqual([1]);
    expect(numbersOf(maskOf([2, 5]), 5)).toEqual([2, 5]);
    expect(numbersOf(1, -1)).toEqual([]);
  });
});
