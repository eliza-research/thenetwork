import { describe, expect, test } from "vitest";
import { simulationSeeds } from "../src/input.ts";

describe("sim-seeds-empty-selection", () => {
  test("sim-seeds-empty-selection", () => {
    { expect(simulationSeeds("1,,2", true)).toEqual([1, 2]); expect(simulationSeeds("1, ,3", true)).toEqual([1, 3]); expect(simulationSeeds(",2", true)).toEqual([2]); }
    { expect(simulationSeeds("1,2", true)).toEqual([1, 2]); expect(simulationSeeds("3")).toEqual([3]); }
  });
});
