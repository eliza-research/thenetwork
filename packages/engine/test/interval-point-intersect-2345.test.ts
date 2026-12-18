import { describe, expect, test } from "vitest";
import { intersect, union } from "../src/interval.ts";

describe("intersect with point intervals", () => {
  test("a point inside a span intersects it", () => {
    expect(union([[5, 5]])).toEqual([[5, 5]]);
    expect(intersect([[5, 5]], [[0, 10]])).toEqual([[5, 5]]);
    expect(intersect([[0, 10]], [[5, 5]])).toEqual([[5, 5]]);
  });
  test("spans that only touch at an endpoint intersect at that point", () => {
    expect(intersect([[0, 5]], [[5, 10]])).toEqual([[5, 5]]);
  });
  test("disjoint and inverted intervals still intersect to nothing", () => {
    expect(intersect([[0, 1]], [[2, 3]])).toEqual([]);
    expect(intersect([[5, 2]], [[0, 10]])).toEqual([]);
  });
});
