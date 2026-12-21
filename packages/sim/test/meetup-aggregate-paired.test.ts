import { describe, expect, test } from "vitest";
import { aggregateMeetupRuns } from "../src/apps/meetup/metrics.ts";
import type { MeetupRunResult } from "../src/apps/meetup/world.ts";

const counts = new Proxy({}, { get: () => 0 });
const city = {
  pokemonTcgAttempts: 0, pokemonTcgLgsHits: 0, loveNonActivityGameStorePicks: 0,
  heldPerMemberMonth: 0, externalSourcingAttempts: 0, externalSourcingAllowed: 0,
};
const cities = new Proxy({}, { get: () => city });
const run = (seed: number, weeks: number) => ({ seed, weeks, counts, cities }) as unknown as MeetupRunResult;

describe("aggregateMeetupRuns pairing", () => {
  test("unpaired arms are refused instead of compared as one result", () => {
    expect(() => aggregateMeetupRuns([run(13, 4)], [run(14, 4)])).toThrow(RangeError);
    expect(() => aggregateMeetupRuns([run(13, 4)], [run(13, 2)])).toThrow(RangeError);
    expect(() => aggregateMeetupRuns([run(13, 4)], [run(13, 4), run(14, 4)])).toThrow(RangeError);
    expect(() => aggregateMeetupRuns([run(13, 4), run(14, 2)], [run(13, 4), run(14, 2)])).toThrow(RangeError);
  });

  test("paired arms aggregate as before", () => {
    const m = aggregateMeetupRuns([run(13, 4), run(14, 4)], [run(13, 4), run(14, 4)]);
    expect(m.seeds).toEqual([13, 14]);
    expect(m.weeks).toBe(4);
  });
});
