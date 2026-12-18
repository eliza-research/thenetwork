import { describe, expect, it } from "vitest";
import { simulationSeeds } from "../src/input.ts";

describe("simulationSeeds duplicates and blank entries", () => {
  it("a seed selected twice runs once, and a trailing comma is not a seed", () => {
    expect(simulationSeeds("1,1,2-3,3", true)).toEqual([1, 2, 3]);
    expect(simulationSeeds("1,2,", true)).toEqual([1, 2]);
    expect(() => simulationSeeds("", true)).toThrow(RangeError);
    expect(() => simulationSeeds(",", true)).toThrow(RangeError);
    expect(() => simulationSeeds(" , ", true)).toThrow(RangeError);
  });

  it("the seed cap counts unique seeds, not duplicate selections", () => {
    expect(simulationSeeds("1-6000,1-6000", true)).toHaveLength(6000);
    expect(() => simulationSeeds("1-10000,10001", true)).toThrow(RangeError);
    expect(() => simulationSeeds("1-10001")).toThrow(RangeError);
  });
});
