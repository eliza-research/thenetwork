import { describe, expect, test } from "vitest";
import { simulationSeeds } from "../src/input.ts";

describe("simulationSeeds repeated selections", () => {
  test("a seed named twice, or covered by two ranges, is selected once", () => {
    expect(simulationSeeds("1,1,2", true)).toEqual([1, 2]);
    expect(simulationSeeds("1-3,2-4", true)).toEqual([1, 2, 3, 4]);
    expect(simulationSeeds("3,1-3", true)).toEqual([3, 1, 2]);
  });
  test("single selections, order and the cap are unchanged", () => {
    expect(simulationSeeds("5")).toEqual([5]);
    expect(simulationSeeds("2-4")).toEqual([2, 3, 4]);
    expect(() => simulationSeeds("4-2")).toThrow(RangeError);
    expect(() => simulationSeeds("1-10000,10001", true)).toThrow(RangeError);
  });
});
