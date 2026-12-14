import { describe, expect, test } from "vitest";
import { overlapInMarkets } from "../src/geo.ts";
import type { MemberId } from "@thenetwork/core";

const HOUR = 3_600_000;
const a = "a" as MemberId;
const b = "b" as MemberId;
const world = (minOverlapHours: number) => ({
  cfg: { cities: ["nyc"], minOverlapHours },
  locationCached: () => new Map([["nyc", [[0, HOUR]]]]),
  get: () => ({ presence: [{ city: "nyc", areas: ["x"] }] }),
}) as never;

describe("overlapInMarkets minimum hours", () => {
  test("a non-finite or negative minimum has no overlap", () => {
    expect(overlapInMarkets(world(NaN), [a, b], 0, 4 * HOUR, ["nyc"])).toBeNull();
    expect(overlapInMarkets(world(Infinity), [a, b], 0, 4 * HOUR, ["nyc"])).toBeNull();
    expect(overlapInMarkets(world(-1), [a, b], 0, 4 * HOUR, ["nyc"])).toBeNull();
  });

  test("a finite minimum still decides by the shared hours", () => {
    expect(overlapInMarkets(world(0.5), [a, b], 0, 4 * HOUR, ["nyc"])?.hours).toBe(1);
    expect(overlapInMarkets(world(3), [a, b], 0, 4 * HOUR, ["nyc"])).toBeNull();
    expect(overlapInMarkets(world(0), [a, b], 0, 4 * HOUR, ["nyc"])?.hours).toBe(1);
  });
});
