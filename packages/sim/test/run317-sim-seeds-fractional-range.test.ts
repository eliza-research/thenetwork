import { describe, expect, test } from "vitest";
import { simulationSeeds } from "../src/input.ts";

describe("sim-seeds-fractional-range", () => {
  test("sim-seeds-fractional-range", () => {
    expect(() => simulationSeeds("1.5-3.5")).toThrow(RangeError);
    expect(simulationSeeds("1-3")).toEqual([1, 2, 3]);
  });
});
