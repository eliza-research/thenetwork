import { describe, expect, test } from "vitest";
import { bandsOverlap } from "../src/spatialIndex.ts";

describe("eng-spatial-bands-infinite", () => {
  test("eng-spatial-bands-infinite", () => {
    expect(bandsOverlap(0, 100, Infinity)).toBe(false);
    expect(bandsOverlap(0, 100, NaN)).toBe(false);
    expect(bandsOverlap(1, 3, 2)).toBe(true);
  });
});
