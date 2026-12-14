import { describe, expect, test } from "vitest";
import { overlapInMarkets } from "../src/geo.ts";

describe("geo-overlap-nan-minoverlap", () => {
  test("geo-overlap-nan-minoverlap", () => {
    const H = 3_600_000;
    const w = { cfg: { minOverlapHours: Number.NaN }, locationCached: () => new Map([["nyc", [[0, H]]]]) } as never;
    expect(overlapInMarkets(w, ["a", "b"] as never, 0, 10 * H, ["nyc"] as never)).toBeNull();
  });
});
