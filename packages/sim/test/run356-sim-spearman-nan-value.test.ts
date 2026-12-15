import { describe, expect, test } from "vitest";
import { spearman } from "../src/planted.ts";

describe("sim-spearman-nan-value", () => {
  test("sim-spearman-nan-value", () => {
    { expect(spearman([1, 2, Number.NaN], [1, 2, 3])).toBe(1); expect(Number.isNaN(spearman([Number.NaN], [1]))).toBe(true); }
    { expect(spearman([1, 2, 3], [3, 2, 1])).toBe(-1); }
  });
});
