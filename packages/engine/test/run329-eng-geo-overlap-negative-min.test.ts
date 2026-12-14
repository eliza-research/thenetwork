import { describe, expect, test } from "vitest";
import { overlapInMarkets } from "../src/geo.ts";

describe("eng-geo-overlap-negative-min", () => {
  test("eng-geo-overlap-negative-min", () => {
    const w = { cfg: { minOverlapHours: -1 }, locationCached: () => new Map([["nyc", [[0, 3600000]]]]) }; expect(overlapInMarkets(w as never, ["a", "b"] as never, 0, 3600000, ["nyc"] as never)).toBeNull();
    const w2 = { cfg: { minOverlapHours: 0.5 }, locationCached: () => new Map([["nyc", [[0, 3600000]]]]) }; expect(overlapInMarkets(w2 as never, ["a", "b"] as never, 0, 3600000, ["nyc"] as never)?.city).toBe("nyc");
  });
});
