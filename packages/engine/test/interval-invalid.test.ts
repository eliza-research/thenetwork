import { describe, expect, test } from "vitest";
import { intersect, subtract, union, validityIncludes, type Interval } from "../src/interval.ts";

describe("interval helpers with invalid intervals", () => {
  test("union drops inverted and non-finite intervals", () => {
    expect(union([[5, 2], [0, 1], [NaN, 3], [2, 3], [4, Infinity]] as Interval[])).toEqual([[0, 1], [2, 3]]);
  });
  test("subtracting an inverted or NaN interval changes nothing", () => {
    expect(subtract([[0, 10]], [7, 3])).toEqual([[0, 10]]);
    expect(subtract([[0, 10]], [NaN, 5])).toEqual([[0, 10]]);
  });
  test("validityIncludes fails closed on a non-finite now or bound", () => {
    expect(validityIncludes({}, Number.NaN)).toBe(false);
    expect(validityIncludes({ validFrom: 0 }, Number.POSITIVE_INFINITY)).toBe(false);
    expect(validityIncludes({ validFrom: Number.NEGATIVE_INFINITY }, 5)).toBe(false);
    expect(validityIncludes({ validTo: Number.NaN }, 5)).toBe(false);
    expect(validityIncludes({ validTo: Number.POSITIVE_INFINITY }, 5)).toBe(false);
    expect(validityIncludes({ validFrom: 0, validTo: 10 }, 5)).toBe(true);
    expect(validityIncludes({}, 5)).toBe(true);
    expect(validityIncludes({ validFrom: 0, validTo: 10 }, 15)).toBe(false);
  });
  test("ordinary union/subtract/intersect are unchanged", () => {
    expect(union([[2, 4], [0, 3]])).toEqual([[0, 4]]);
    expect(subtract([[0, 10]], [3, 5])).toEqual([[0, 3], [5, 10]]);
    expect(intersect([[0, Infinity]], [[0, 5]])).toEqual([[0, 5]]);
  });
});
