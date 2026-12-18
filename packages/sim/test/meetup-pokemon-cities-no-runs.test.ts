import { describe, expect, test } from "vitest";
import { aggregateMeetupRuns } from "../src/apps/meetup/metrics.ts";
import type { MeetupRunResult } from "../src/apps/meetup/world.ts";

type Run = MeetupRunResult;

function runWith(attempts: number, hits: number): Run {
  const city = {
    pokemonTcgAttempts: attempts,
    pokemonTcgLgsHits: hits,
    loveNonActivityGameStorePicks: 0,
    heldPerMemberMonth: 0,
    externalSourcingAttempts: 0,
    externalSourcingAllowed: 0,
  };
  return {
    seed: 1,
    weeks: 4,
    counts: new Proxy({}, { get: () => 0 }),
    cities: { nyc: city, sf: city, la: city, chicago: city, miami: city },
  } as unknown as Run;
}

describe("aggregateMeetupRuns pokemonTcgCitiesHit", () => {
  test("no meetup runs hits no cities, instead of every city vacuously", () => {
    const aggregate = aggregateMeetupRuns([], []);
    expect(aggregate.seeds).toEqual([]);
    expect(aggregate.pokemonTcgCitiesHit).toBe(0);
  });

  test("a run that hits every attempt in every city still counts them all", () => {
    expect(aggregateMeetupRuns([], [runWith(2, 2)]).pokemonTcgCitiesHit).toBe(5);
    expect(aggregateMeetupRuns([], [runWith(2, 1)]).pokemonTcgCitiesHit).toBe(0);
    expect(aggregateMeetupRuns([], [runWith(0, 0)]).pokemonTcgCitiesHit).toBe(0);
  });
});
