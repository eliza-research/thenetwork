import { describe, expect, test } from "vitest";
import { Rng } from "../src/rng.ts";

describe("Rng.weighted", () => {
  test("invalid weights throw instead of silently returning the last item", () => {
    expect(() => new Rng(1).weighted([["a", Number.NaN], ["b", 1]])).toThrow();
    expect(() => new Rng(1).weighted([["a", -1], ["b", 2]])).toThrow();
    expect(() => new Rng(1).weighted([["a", 0], ["b", 0]])).toThrow();
    expect(() => new Rng(1).weighted([])).toThrow("weighted pick from empty array");
  });
  test("valid weights still draw", () => {
    expect(["a", "b"]).toContain(new Rng(1).weighted([["a", 1], ["b", 1]]));
  });
});
