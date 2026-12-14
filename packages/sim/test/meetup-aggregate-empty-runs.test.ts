import { describe, expect, test } from "vitest";
import { aggregateMeetupRuns } from "../src/apps/meetup/metrics.ts";
import type { MeetupRunResult } from "../src/apps/meetup/world.ts";

const run = (hits: number): MeetupRunResult => {
  const city = {
    pokemonTcgAttempts: 1, pokemonTcgLgsHits: hits,
    slopNonActivityGameStorePicks: 0, heldPerMemberMonth: 0,
    externalSourcingAttempts: 0, externalSourcingAllowed: 0,
  };
  return {
    seed: 13, arm: "meetup", weeks: 4,
    counts: new Proxy({}, { get: () => 0 }),
    cities: { nyc: city, sf: city, la: city, chicago: city, miami: city },
  } as unknown as MeetupRunResult;
};

describe("aggregateMeetupRuns empty runs", () => {
  test("an empty run list hits no cities", () => {
    const metrics = aggregateMeetupRuns([], []);
    expect(metrics.pokemonTcgCitiesHit).toBe(0);
    expect(metrics.seeds).toEqual([]);
    expect(metrics.weeks).toBe(0);
  });

  test("a run that hits every city still counts them and a miss does not", () => {
    expect(aggregateMeetupRuns([], [run(1)]).pokemonTcgCitiesHit).toBe(5);
    expect(aggregateMeetupRuns([], [run(0)]).pokemonTcgCitiesHit).toBe(0);
  });
});
