import { describe, expect, test } from "vitest";
import { intersect, subtract, union, type Interval } from "../src/interval.ts";

describe("interval helpers with invalid intervals", () => {
  test("union drops inverted and non-finite intervals", () => {
    expect(union([[5, 2], [0, 1], [NaN, 3], [2, 3], [4, Infinity]] as Interval[])).toEqual([[0, 1], [2, 3]]);
  });
  test("subtracting an inverted or NaN interval changes nothing", () => {
    expect(subtract([[0, 10]], [7, 3])).toEqual([[0, 10]]);
    expect(subtract([[0, 10]], [NaN, 5])).toEqual([[0, 10]]);
  });
  test("ordinary union/subtract/intersect are unchanged", () => {
    expect(union([[2, 4], [0, 3]])).toEqual([[0, 4]]);
    expect(subtract([[0, 10]], [3, 5])).toEqual([[0, 3], [5, 10]]);
    expect(intersect([[0, Infinity]], [[0, 5]])).toEqual([[0, 5]]);
  });

  test("an unbounded intersection keeps its unbounded end", () => {
    expect(intersect([[0, Infinity]], [[5, Infinity]])).toEqual([[5, Infinity]]);
    expect(intersect([[-Infinity, 0]], [[-Infinity, -5]])).toEqual([[-Infinity, -5]]);
    expect(intersect([[0, Infinity], [10, 20]], [[5, 15]])).toEqual([[5, 15]]);
    expect(intersect([[0, 10]], [[20, 30]])).toEqual([]);
  });
});
