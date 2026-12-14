import { describe, expect, test } from "vitest";
import { emptySearchTally, tallySearch } from "../src/match/search.ts";

describe("emptySearchTally", () => {
  test("the shared empty tally cannot be rewritten", () => {
    expect(Object.isFrozen(emptySearchTally)).toBe(true);
    expect(Object.isFrozen(emptySearchTally.refusals)).toBe(true);
    expect(emptySearchTally.members).toBe(0);
  });

  test("tallying from the empty tally still counts", () => {
    const result = {
      kept: [], checks: 3, touches: 2, exact: true, unseenBound: -1,
      counters: { bounds: 1, checksAfterSettled: 0, boundViolations: 0, packBoundViolations: 0, classCapViolations: 0, memoHits: 0, refusals: { age: 2 } },
    } as never;
    const tally = tallySearch(emptySearchTally, result);
    expect(tally.members).toBe(1);
    expect(tally.checks).toBe(3);
    expect(tally.refusals).toEqual({ age: 2 });
    expect(emptySearchTally.members).toBe(0);
  });
});
