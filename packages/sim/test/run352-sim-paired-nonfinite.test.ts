import { describe, expect, test } from "vitest";
import { paired } from "../src/paired.ts";

describe("sim-paired-nonfinite", () => {
  test("sim-paired-nonfinite", () => {
    { expect(() => paired([1, Number.NaN], [2, 3])).toThrow(/finite/); expect(() => paired([1, 2], [2, Number.POSITIVE_INFINITY])).toThrow(/finite/); }
    { const p = paired([1, 2], [2, 4]); expect(p.meanA).toBe(1.5); expect(p.meanB).toBe(3); }
  });
});
