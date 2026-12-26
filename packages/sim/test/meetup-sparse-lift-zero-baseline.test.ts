import { expect, it } from "vitest";
import { aggregateMeetupRuns } from "../src/apps/meetup/metrics.ts";

const run = (held: number) => ({
  seed: 1, weeks: 2,
  counts: new Proxy({}, { get: () => 0 }),
  cities: Object.fromEntries(["nyc", "sf", "la", "chicago", "miami"].map(c => [c, {
    pokemonTcgAttempts: 0, pokemonTcgLgsHits: 0, loveNonActivityGameStorePicks: 0,
    externalSourcingAttempts: 0, externalSourcingAllowed: 0, heldPerMemberMonth: held,
  }])),
}) as never;

it("sparse-city lift is not infinite when the baseline held nothing", () => {
  expect(aggregateMeetupRuns([run(0)], [run(0.5)]).sparseCityMatchLift).toBe(0);
  expect(aggregateMeetupRuns([run(0.2)], [run(0.5)]).sparseCityMatchLift).toBeCloseTo(2.5);
});
