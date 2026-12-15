import { describe, expect, test } from "vitest";
import { simulationSeeds } from "../src/input.ts";

describe("sim-input-seeds-duplicate", () => {
  test("sim-input-seeds-duplicate", () => {
    { expect(simulationSeeds("1,2,1,2-3", true)).toEqual([1, 2, 3]); }
    { expect(simulationSeeds("1-3")).toEqual([1, 2, 3]); expect(simulationSeeds("4,5", true)).toEqual([4, 5]); }
  });
});
