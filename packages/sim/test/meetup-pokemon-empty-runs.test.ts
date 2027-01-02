import { describe, expect, test } from "vitest";
import { aggregateMeetupRuns } from "../src/apps/meetup/metrics.ts";

const city = { pokemonTcgAttempts: 1, pokemonTcgLgsHits: 1, heldPerMemberMonth: 0, externalSourcingAttempts: 0, externalSourcingAllowed: 0, loveNonActivityGameStorePicks: 0 };
const run = { seed: 1, weeks: 1, counts: new Proxy({}, { get: () => 0 }),
  cities: { nyc: city, sf: city, la: city, chicago: city, miami: city } } as never;

describe("aggregateMeetupRuns pokemonTcgCitiesHit", () => {
  test("empty run list hits no cities; a hitting run still counts all five", () => {
    expect(aggregateMeetupRuns([], []).pokemonTcgCitiesHit).toBe(0);
    expect(aggregateMeetupRuns([], [run]).pokemonTcgCitiesHit).toBe(5);
  });
});
