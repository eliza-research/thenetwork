import { describe, expect, it } from "vitest";
import { Rng } from "../src/rng.ts";

describe("Rng.weighted weight validation", () => {
  it("rejects empty, all-zero, negative, and non-finite weights instead of picking an arbitrary item", () => {
    const rng = new Rng(1);
    expect(() => rng.weighted([])).toThrow("weighted pick from empty array");
    expect(() => rng.weighted([["a", 0], ["b", 0]])).toThrow("positive total");
    expect(() => rng.weighted([["a", -1], ["b", 2]])).toThrow("positive total");
    expect(() => rng.weighted([["a", Number.NaN], ["b", 1]])).toThrow("positive total");
  });

  it("still picks the only positively weighted item", () => {
    expect(new Rng(1).weighted([["a", 0], ["b", 1]])).toBe("b");
  });
});
