import { describe, expect, it } from "vitest";
import { simulationSeeds } from "../src/input.ts";
describe("simulationSeeds", () => {
  it("refuses fractional bounds and dedupes repeats", () => {
    expect(() => simulationSeeds("1.5-3")).toThrow(/seeds/);
    expect(simulationSeeds("1,1,2-3", true)).toEqual([1, 2, 3]);
    expect(simulationSeeds("2-4")).toEqual([2, 3, 4]);
  });
});
