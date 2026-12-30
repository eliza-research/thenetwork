import { describe, expect, test } from "vitest";
import { Rng } from "../src/rng.ts";

describe("Rng.weighted degenerate weights", () => {
  test("no positive weight is refused, not silently drawn", () => {
    expect(() => new Rng(1).weighted([])).toThrow(RangeError);
    expect(() => new Rng(1).weighted([["a", 0], ["b", 0]])).toThrow(RangeError);
    expect(() => new Rng(1).weighted([["a", -1], ["b", 2]])).toThrow(RangeError);
    expect(() => new Rng(1).weighted([["a", NaN]])).toThrow(RangeError);
  });

  test("ordinary weights draw as before and a zero weight is never drawn", () => {
    expect(new Rng(1).weighted([["only", 1]])).toBe("only");
    for (let seed = 0; seed < 20; seed++)
      expect(new Rng(seed).weighted([["never", 0], ["always", 1]])).toBe("always");
  });
});
