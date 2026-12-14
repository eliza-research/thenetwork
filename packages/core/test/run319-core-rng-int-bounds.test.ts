import { describe, expect, test } from "vitest";
import { Rng } from "../src/rng.ts";

describe("core-rng-int-bounds", () => {
  test("core-rng-int-bounds", () => {
    expect(() => new Rng(1).int(3, 2)).toThrow(RangeError);
    expect(() => new Rng(1).int(0.5, 2)).toThrow(RangeError);
    const v = new Rng(1).int(2, 4); expect(v).toBeGreaterThanOrEqual(2); expect(v).toBeLessThanOrEqual(4);
  });
});
