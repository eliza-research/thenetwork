import { describe, expect, it } from "vitest";
import { EngineRng, Rng } from "../src/rng.ts";

describe("Rng.sample distinct items", () => {
  it("never returns the same value twice", () => {
    for (let seed = 1; seed <= 20; seed++) {
      const picked = new Rng(seed).sample(["a", "a", "b", "b", "c"], 3);
      expect(new Set(picked).size).toBe(picked.length);
      expect(picked.length).toBe(3);
    }
  });
  it("caps at the number of distinct values", () => {
    expect(new Rng(7).sample(["x", "x", "x"], 3)).toEqual(["x"]);
    expect(new EngineRng(7).sample(["x", "x", "y"], 3).sort()).toEqual(["x", "y"]);
  });
  it("keeps distinct inputs at full size", () => {
    expect(new Rng(3).sample([1, 2, 3, 4], 4).sort()).toEqual([1, 2, 3, 4]);
  });
});
