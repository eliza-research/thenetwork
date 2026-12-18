import { describe, expect, test } from "vitest";
import { EngineRng, Rng } from "../src/rng.ts";

describe("rng int bounds", () => {
  test("Rng.int refuses bounds it cannot draw inside", () => {
    const rng = new Rng(1);
    // A reversed range used to draw above maxInclusive (3..5 for int(5, 2)),
    // and a fractional bound could draw past it (3 for int(0, 2.5)).
    expect(() => rng.int(5, 2)).toThrow(RangeError);
    expect(() => rng.int(0, 2.5)).toThrow(RangeError);
    expect(() => rng.int(Number.NaN, 5)).toThrow(RangeError);
    expect(() => rng.int(0, Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });

  test("EngineRng.int refuses a bound with no valid index", () => {
    const rng = new EngineRng(1);
    // int(0) used to return 0 and int(-3) a negative index.
    expect(() => rng.int(0)).toThrow(RangeError);
    expect(() => rng.int(-3)).toThrow(RangeError);
    expect(() => rng.int(2.5)).toThrow(RangeError);
    expect(() => rng.int(Number.NaN)).toThrow(RangeError);
  });

  test("a refused draw does not advance the stream, and valid draws are unchanged", () => {
    const rng = new Rng(7);
    expect(() => rng.int(5, 2)).toThrow(RangeError);
    expect(rng.next()).toBe(new Rng(7).next());

    expect(new Rng(1).int(3, 3)).toBe(3);
    expect(new EngineRng(1).int(1)).toBe(0);
    for (let seed = 0; seed < 50; seed++) {
      const v = new Rng(seed).int(-2, 4);
      expect(v).toBeGreaterThanOrEqual(-2);
      expect(v).toBeLessThanOrEqual(4);
      const e = new EngineRng(seed).int(6);
      expect(e).toBeGreaterThanOrEqual(0);
      expect(e).toBeLessThan(6);
    }
  });
});
