import { describe, expect, test } from "vitest";
import { intersect, union } from "../src/interval.ts";

describe("interval intersection at a point", () => {
  test("a point interval inside another interval intersects at that point", () => {
    expect(intersect([[1, 1]], [[0, 2]])).toEqual([[1, 1]]);
    expect(intersect([[0, 2]], [[1, 1]])).toEqual([[1, 1]]);
  });

  test("intervals that touch at an endpoint intersect at that endpoint", () => {
    expect(intersect([[0, 1]], [[1, 2]])).toEqual([[1, 1]]);
  });

  test("disjoint and ordinary intersections are unchanged", () => {
    expect(intersect([[0, 1]], [[2, 3]])).toEqual([]);
    expect(intersect([[0, 3]], [[1, 2]])).toEqual([[1, 2]]);
    expect(union([[1, 1]])).toEqual([[1, 1]]);
  });
});
