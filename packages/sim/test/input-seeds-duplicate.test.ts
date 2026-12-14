import { describe, expect, it } from "vitest";
import { simulationSeeds } from "../src/input.ts";

describe("simulationSeeds duplicates and blank entries", () => {
  it("a seed selected twice runs once, and a trailing comma is not a seed", () => {
    expect(simulationSeeds("1,1,2-3,3", true)).toEqual([1, 2, 3]);
    expect(simulationSeeds("1,2,", true)).toEqual([1, 2]);
  });
});
