import { describe, expect, test } from "vitest";
import { intersect } from "../src/interval.ts";

describe("eng-interval-intersect-point", () => {
  test("eng-interval-intersect-point", () => {
    expect(intersect([[1, 1]], [[0, 2]])).toEqual([[1, 1]]);
    expect(intersect([[0, 1]], [[1, 2]])).toEqual([[1, 1]]);
    expect(intersect([[0, 1]], [[2, 3]])).toEqual([]);
  });
});
