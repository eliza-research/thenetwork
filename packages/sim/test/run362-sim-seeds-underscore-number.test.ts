import { describe, expect, test } from "vitest";
import { simulationSeeds, simulationSeed } from "../src/input.ts";

describe("sim-seeds-underscore-number", () => {
  test("sim-seeds-underscore-number", () => {
    { expect(simulationSeeds("1_000")).toEqual([1000]); expect(simulationSeeds("1_000,2_000", true)).toEqual([1000, 2000]); expect(simulationSeed(" 1_500 ")).toBe(1500); }
    { expect(simulationSeeds("1,2", true)).toEqual([1, 2]); expect(simulationSeeds("3")).toEqual([3]); }
  });
});
