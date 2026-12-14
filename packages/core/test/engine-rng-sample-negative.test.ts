import { describe, expect, test } from "vitest";
import { EngineRng, Rng } from "../src/rng.ts";

describe("EngineRng.sample bounds", () => {
  test("a negative k samples nothing, like Rng.sample", () => {
    expect(new EngineRng(1).sample(["a", "b", "c"], -1)).toEqual([]);
    expect(new EngineRng(1).sample(["a", "b", "c"], -3)).toEqual([]);
    expect(new Rng(1).sample(["a", "b", "c"], -1)).toEqual([]);
  });

  test("k of 0 and k past the end keep their meaning", () => {
    expect(new EngineRng(1).sample(["a", "b", "c"], 0)).toEqual([]);
    expect(new EngineRng(1).sample(["a", "b", "c"], 99).sort()).toEqual(["a", "b", "c"]);
  });

  test("an in-range k still samples k distinct items", () => {
    const picked = new EngineRng(1).sample(["a", "b", "c", "d"], 2);
    expect(picked).toHaveLength(2);
    expect(new Set(picked).size).toBe(2);
  });
});
