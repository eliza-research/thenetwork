import { describe, expect, test } from "vitest";
import { preparedEngine } from "../src/tick-engine.ts";

const request = (members: unknown[]) => ({
  key: "run-1",
  input: { now: 1_000, members, exposureDebt: {} },
  config: {},
  deps: {},
}) as never;

const result = {
  proposals: [],
  asks: [],
  memberStanding: [],
  runLog: {
    emptyStates: [],
    exposureDebt: {},
    searchOutcomes: [
      { memberId: "a", lane: "Intro", outcome: "empty", unseenBound: 3 },
      { memberId: "b", lane: "Intro", outcome: "budgeted", unseenBound: 7 },
    ],
  },
} as never;

describe("preparedEngine searchOutcomes commit filter", () => {
  test("a changed member's prepared search outcome does not commit stale", async () => {
    const step = preparedEngine({
      request: request([{ id: "a" }, { id: "b" }]),
      result,
    });
    // Member b changed during the compute; a did not.
    const committed = await step(request([{ id: "a" }, { id: "b", paused: true }]));
    expect(committed.runLog.searchOutcomes?.map(o => o.memberId)).toEqual(["a"]);
  });
});
