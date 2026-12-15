import { describe, expect, test } from "vitest";
import { aggregateMeetupRuns } from "../src/apps/meetup/metrics.ts";

describe("sim-meetup-aggregate-empty-cities", () => {
  test("sim-meetup-aggregate-empty-cities", () => {
    { expect(aggregateMeetupRuns([], []).pokemonTcgCitiesHit).toBe(0); }
    { expect(aggregateMeetupRuns([], []).seeds).toEqual([]); expect(aggregateMeetupRuns([], []).weeks).toBe(0); }
  });
});
