import { describe, expect, it } from "vitest";
import { EngineRng, Rng } from "../src/rng.ts";

describe("sample with a non-finite or negative k", () => {
  it("returns no items for NaN or negative k in both RNGs", () => {
    expect(new Rng(1).sample([1, 2, 3], Number.NaN)).toEqual([]);
    expect(new Rng(1).sample([1, 2, 3], -1)).toEqual([]);
    expect(new EngineRng(1).sample([1, 2, 3], Number.NaN)).toEqual([]);
    expect(new EngineRng(1).sample([1, 2, 3], -1)).toEqual([]);
  });
  it("still samples k distinct items and caps at the array length", () => {
    expect(new Rng(1).sample([1, 2, 3], 2)).toHaveLength(2);
    expect(new EngineRng(1).sample([1, 2, 3], 99)).toHaveLength(3);
  });
});
