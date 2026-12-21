import { describe, expect, test } from "vitest";
import { emptySearchTally } from "@thenetwork/engine";
import { storedRunSummary, type StoredRunSummary } from "../service/run-summary.ts";

const stored = (search?: StoredRunSummary["search"], searchOutcomes?: StoredRunSummary["searchOutcomes"]) =>
  ({ id: "run-1", search, searchOutcomes } as unknown as StoredRunSummary);

describe("storedRunSummary copies", () => {
  test("a legacy summary gets its own refusals tally, not the shared empty one", () => {
    const first = storedRunSummary(stored());
    first.search.refusals.budget = 3;
    const second = storedRunSummary(stored());
    expect(second.search.refusals).toEqual({});
  });

  test("mutating the read summary does not rewrite the stored one", () => {
    const outcomes = [{ memberId: "m1" }] as unknown as NonNullable<StoredRunSummary["searchOutcomes"]>;
    const read = storedRunSummary(stored({ ...emptySearchTally, refusals: { budget: 1 } }, outcomes));
    read.search.refusals.budget = 9;
    read.searchOutcomes.push({} as never);
    read.searchOutcomes[0]!.memberId = "changed";
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]!.memberId).toBe("m1");
    expect(storedRunSummary(stored({ ...emptySearchTally, refusals: { budget: 1 } })).search.refusals).toEqual({ budget: 1 });
  });
});
