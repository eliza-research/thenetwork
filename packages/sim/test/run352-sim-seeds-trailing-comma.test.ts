import { describe, expect, test } from "vitest";
import { simulationSeeds } from "../src/input.ts";

describe("sim-seeds-trailing-comma", () => {
  test("sim-seeds-trailing-comma", () => {
    { expect(simulationSeeds("1,2,", true)).toEqual([1, 2]); expect(simulationSeeds(" 3 , 5 ", true)).toEqual([3, 5]); }
    { expect(simulationSeeds("1-3")).toEqual([1, 2, 3]); expect(() => simulationSeeds("", true)).toThrow(/--seeds/); }
    { expect(() => simulationSeeds("1,,2", true)).toThrow(/--seeds/); expect(simulationSeeds(",1,2", true)).toEqual([1, 2]); }
  });
});
