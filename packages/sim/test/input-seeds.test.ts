import { describe, expect, test } from "vitest";
import { simulationSeed, simulationSeeds } from "../src/input.ts";
describe("simulation seeds", () => {
  test("fractional seeds refuse and duplicates collapse", () => {
    expect(simulationSeed("42")).toBe(42);
    expect(() => simulationSeed("1.5")).toThrow(RangeError);
    expect(simulationSeeds("1-3")).toEqual([1, 2, 3]);
    expect(() => simulationSeeds("1.5-3.5")).toThrow(RangeError);
    expect(simulationSeeds("3,3,4", true)).toEqual([3, 4]);
  });
});
