import { describe, expect, test } from "vitest";
import { simulationSeeds } from "../src/input.ts";

describe("sim-seeds-duplicate-selection", () => {
  test("sim-seeds-duplicate-selection", () => {
    expect(simulationSeeds("1,1,2", true)).toEqual([1, 2]);
    expect(simulationSeeds("1-3,2-4", true)).toEqual([1, 2, 3, 4]);
    expect(simulationSeeds("5")).toEqual([5]);
  });
});
