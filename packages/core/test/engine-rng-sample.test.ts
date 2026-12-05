import { describe, expect, test } from "vitest";
import { EngineRng } from "../src/rng.ts";

describe("EngineRng.sample bounds", () => {
  test("returns an empty array when k <= 0 instead of slicing from the end", () => {
    const rng = new EngineRng(42);
    expect(rng.sample([1, 2, 3, 4], -1)).toEqual([]);
    expect(rng.sample([1, 2, 3, 4], -3)).toEqual([]);
    expect(rng.sample([1, 2, 3, 4], 0)).toEqual([]);
  });

  test("returns at most arr.length distinct elements for positive k", () => {
    const rng = new EngineRng(42);
    expect(rng.sample([1, 2, 3, 4], 2)).toHaveLength(2);
    expect(rng.sample([1, 2, 3, 4], 10)).toHaveLength(4);
  });
});
