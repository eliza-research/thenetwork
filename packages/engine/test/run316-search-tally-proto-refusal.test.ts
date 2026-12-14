import { describe, expect, test } from "vitest";
import { emptySearchTally, tallySearch } from "../src/match/search.ts";

describe("search-tally-proto-refusal", () => {
  test("search-tally-proto-refusal", () => {
    const result = { kept: [], checks: 0, touches: 0, exact: true, unseenBound: 0, counters: { bounds: 0, checksAfterSettled: 0, boundViolations: 0, packBoundViolations: 0, classCapViolations: 0, memoHits: 0, refusals: Object.fromEntries([["__proto__", 2]]) } } as never;
    expect(tallySearch(emptySearchTally, result).refusals["__proto__"]).toBe(2);
  });
});
