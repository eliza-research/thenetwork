import { describe, expect, test } from "vitest";
import { simulationSeeds } from "../src/input.ts";

describe("simulationSeeds duplicate selections", () => {
  test("overlapping ranges and repeats keep each seed once, in order", () => {
    expect(simulationSeeds("1-3,2,3-4", true)).toEqual([1, 2, 3, 4]);
    expect(simulationSeeds("2,2", true)).toEqual([2]);
    expect(simulationSeeds("1-3")).toEqual([1, 2, 3]);
  });
});
