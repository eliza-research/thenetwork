import { describe, expect, test } from "vitest";
import { aggregateMeetupRuns } from "../src/apps/meetup/metrics.ts";

describe("sim-meetup-aggregate-empty", () => {
  test("sim-meetup-aggregate-empty", () => {
    expect(aggregateMeetupRuns([], []).pokemonTcgCitiesHit).toBe(0);
    expect(aggregateMeetupRuns([], []).seeds).toEqual([]);
  });
});
