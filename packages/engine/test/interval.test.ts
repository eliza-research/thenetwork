import { describe, expect, it } from "vitest";
import { intersect, subtract, union, validityIncludes } from "../src/interval.ts";

describe("interval helpers", () => {
  it("subtract leaves intervals intact when subtracting an empty or inverted interval", () => {
    expect(subtract([[0, 20]], [10, 10])).toEqual([[0, 20]]);
    expect(subtract([[0, 20]], [12, 8])).toEqual([[0, 20]]);
    expect(subtract([[0, 20]], [Number.NaN, 10])).toEqual([[0, 20]]);
  });

  it("subtract removes valid interior and boundary ranges", () => {
    expect(subtract([[0, 20]], [5, 15])).toEqual([[0, 5], [15, 20]]);
    expect(subtract([[0, 20]], [0, 20])).toEqual([]);
  });

  it("union drops empty, inverted, and non-finite intervals", () => {
    expect(union([[0, 4], [10, 10], [12, 5], [Number.NaN, 3], [4, 8]])).toEqual([[0, 8]]);
  });

  it("intersect and validityIncludes preserve standard semantics", () => {
    expect(intersect([[0, 10]], [[5, 15]])).toEqual([[5, 10]]);
    expect(validityIncludes({ validFrom: 10, validTo: 20 }, 15)).toBe(true);
    expect(validityIncludes({ validFrom: 10, validTo: 20 }, 25)).toBe(false);
  });
});
