import { describe, expect, it } from "vitest";
import { cityBucketGeo, overlapInMarkets } from "../src/geo.ts";
import type { MemberId } from "@thenetwork/core";

const HOUR = 3_600_000;
const a = "a" as MemberId;
const b = "b" as MemberId;

// Minimal World stub: both members present in nyc for the whole window, sharing area "x".
const world = {
  cfg: { cities: ["nyc"], minOverlapHours: 1 },
  locationCached: () => new Map([["nyc", [[0, 4 * HOUR]]]]),
  get: (id: MemberId) => (id === a || id === b
    ? { presence: [{ city: "nyc", areas: ["x"] }] }
    : undefined),
} as never;

describe("geo overlap identity", () => {
  it("empty, single and duplicated id lists have no overlap", () => {
    expect(overlapInMarkets(world, [], 0, 4 * HOUR, ["nyc"])).toBeNull();
    expect(overlapInMarkets(world, [a], 0, 4 * HOUR, ["nyc"])).toBeNull();
    expect(overlapInMarkets(world, [a, a], 0, 4 * HOUR, ["nyc"])).toBeNull();
  });

  it("a NaN or inverted window has no overlap instead of NaN hours", () => {
    expect(overlapInMarkets(world, [a, b], NaN, NaN, ["nyc"])).toBeNull();
    expect(overlapInMarkets(world, [a, b], 4 * HOUR, 0, ["nyc"])).toBeNull();
  });

  it("two distinct members still overlap", () => {
    expect(overlapInMarkets(world, [a, b], 0, 4 * HOUR, ["nyc"])?.hours).toBe(4);
  });

  it("sharesArea needs two distinct known members", () => {
    expect(cityBucketGeo.sharesArea(world, [a, a], "nyc")).toBe(false);
    expect(cityBucketGeo.sharesArea(world, [a, "ghost" as MemberId], "nyc")).toBe(false);
    expect(cityBucketGeo.sharesArea(world, [a, b], "nyc")).toBe(true);
  });
});
