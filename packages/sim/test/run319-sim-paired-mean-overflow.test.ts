import { describe, expect, test } from "vitest";
import { paired, meanInterval } from "../src/paired.ts";

describe("sim-paired-mean-overflow", () => {
  test("sim-paired-mean-overflow", () => {
    expect(paired([1e308, 1e308], [1e308, 1e308]).meanA).toBe(1e308);
    expect(paired([-1e308, 1e308], [0, 0]).meanA).toBe(0);
    expect(paired([1, 3], [2, 4]).meanA).toBe(2);
  });
});
