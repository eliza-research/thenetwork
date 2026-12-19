import { describe, expect, test } from "vitest";
import { evenlySpacedSample } from "../src/judge/sample.ts";

describe("evenlySpacedSample", () => {
  test("spans the whole list instead of stopping at the first k items", () => {
    const items = Array.from({ length: 199 }, (_, i) => i);
    const sample = evenlySpacedSample(items, 100);
    expect(sample).toHaveLength(100);
    expect(sample[0]).toBe(0);
    expect(sample.at(-1)).toBe(197);
    expect(new Set(sample).size).toBe(100);
  });

  test("reaches the tail when the length is not a multiple of k", () => {
    const items = Array.from({ length: 100 }, (_, i) => i);
    const sample = evenlySpacedSample(items, 30);
    expect(sample).toHaveLength(30);
    expect(sample.at(-1)).toBe(96);
  });

  test("returns every item when k covers the list, and nothing for a bad k", () => {
    expect(evenlySpacedSample([1, 2, 3], 3)).toEqual([1, 2, 3]);
    expect(evenlySpacedSample([1, 2, 3], 10)).toEqual([1, 2, 3]);
    expect(evenlySpacedSample([1, 2, 3], 0)).toEqual([]);
    expect(evenlySpacedSample([], 5)).toEqual([]);
  });
});
