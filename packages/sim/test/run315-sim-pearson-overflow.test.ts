import { describe, expect, test } from "vitest";
import { pearson } from "../src/planted.ts";

describe("sim-pearson-overflow", () => {
  test("sim-pearson-overflow", () => {
    expect(pearson([1e308, 1.5e308], [1e308, 1.5e308])).toBeCloseTo(1);
  });
});
