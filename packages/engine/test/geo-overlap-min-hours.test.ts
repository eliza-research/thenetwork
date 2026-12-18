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
  it("a NaN minimum overlap has no overlap instead of passing any positive overlap", () => {
    expect(overlapInMarkets(worldWith(Number.NaN), [a, b], 0, 4 * HOUR, ["nyc"])).toBeNull();
  });

  it("a finite minimum still overlaps", () => {
    expect(overlapInMarkets(worldWith(1), [a, b], 0, 4 * HOUR, ["nyc"])?.hours).toBe(4);
  });
});
