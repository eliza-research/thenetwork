import { describe, expect, it } from "vitest";
import { overlapInMarkets } from "../src/geo.ts";
import type { MemberId } from "@thenetwork/core";

const HOUR = 3_600_000;
const a = "a" as MemberId;
const b = "b" as MemberId;

const worldWith = (minOverlapHours: number) => ({
  cfg: { cities: ["nyc"], minOverlapHours },
  locationCached: () => new Map([["nyc", [[0, 4 * HOUR]]]]),
  get: () => ({ presence: [{ city: "nyc", areas: ["x"] }] }),
}) as never;

describe("geo overlap minimum hours", () => {
  it("a NaN, negative, or infinite minimum has no overlap instead of waiving/clamping the requirement", () => {
    expect(overlapInMarkets(worldWith(Number.NaN), [a, b], 0, 4 * HOUR, ["nyc"])).toBeNull();
    expect(overlapInMarkets(worldWith(-1), [a, b], 0, 4 * HOUR, ["nyc"])).toBeNull();
    expect(overlapInMarkets(worldWith(Number.POSITIVE_INFINITY), [a, b], 0, 4 * HOUR, ["nyc"])).toBeNull();
    expect(overlapInMarkets(worldWith(Number.NEGATIVE_INFINITY), [a, b], 0, 4 * HOUR, ["nyc"])).toBeNull();
  });

  it("a finite minimum still overlaps", () => {
    expect(overlapInMarkets(worldWith(1), [a, b], 0, 4 * HOUR, ["nyc"])?.hours).toBe(4);
    expect(overlapInMarkets(worldWith(0), [a, b], 0, 4 * HOUR, ["nyc"])?.hours).toBe(4);
  });
});
