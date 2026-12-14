import { describe, expect, test } from "vitest";
import { lorenz } from "../src/policy.ts";

describe("lorenz-points-cap", () => {
  test("lorenz-points-cap", () => {
    expect(lorenz([1, 2, 3], 1_000_000)).toHaveLength(1000);
    expect(lorenz([1, 2, 3], 4)).toHaveLength(4);
    expect(lorenz([1, 2, 3], Number.NaN)).toHaveLength(10);
  });
});
