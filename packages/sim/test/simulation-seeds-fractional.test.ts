import { describe, expect, test } from "vitest";
import { simulationSeed, simulationSeeds } from "../src/input.ts";

describe("simulation seed parsing", () => {
  test("a fractional seed is refused", () => {
    expect(() => simulationSeed("1.5")).toThrow(RangeError);
    expect(() => simulationSeed("1e400")).toThrow(RangeError);
    expect(() => simulationSeeds("1.5-3")).toThrow(RangeError);
    expect(() => simulationSeeds("1,2.5", true)).toThrow(RangeError);
  });
  test("integer seeds and ranges are unchanged", () => {
    expect(simulationSeed("42")).toBe(42);
    expect(simulationSeed("-3")).toBe(-3);
    expect(simulationSeed("0x10")).toBe(16);
    expect(simulationSeeds("1-3")).toEqual([1, 2, 3]);
    expect(simulationSeeds("1,3", true)).toEqual([1, 3]);
  });
});
