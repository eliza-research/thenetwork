import { describe, expect, test } from "vitest";
import { krippendorffAlphaBinary } from "../src/packs/dating/clef-fit/fit.ts";

describe("eng-krippendorff-nonbinary", () => {
  test("eng-krippendorff-nonbinary", () => {
    expect(krippendorffAlphaBinary([[1, 1, 2], [0, 0, Number.NaN]])).toBe(1);
    expect(krippendorffAlphaBinary([[1, 0], [1, 0]])).toBeLessThan(1);
  });
});
