import { describe, expect, test } from "vitest";
import { preparedEngine } from "../src/tick-engine.ts";

const request = (members: unknown[], exposureDebt: Record<string, number>) => ({
  key: "run-1",
  input: { now: 1_000, members, exposureDebt },
  config: {},
  deps: {},
}) as never;

const result = {
  proposals: [],
  asks: [],
  memberStanding: [],
  runLog: {
    emptyStates: [
      { intentId: "i-a", memberId: "a", reason: "no_candidates" },
      { intentId: "i-b", memberId: "b", reason: "no_candidates" },
    ],
    exposureDebt: { a: 1, b: 5 },
  },
} as never;

describe("preparedEngine runLog commit filter", () => {
  test("emptyStates and exposureDebt of a changed member do not commit stale", async () => {
    const step = preparedEngine({
      request: request([{ id: "a" }, { id: "b" }], { a: 0, b: 2 }),
      result,
    });
    // Member b changed during the compute (paused, debt moved); a did not.
    const committed = await step(request([{ id: "a" }, { id: "b", paused: true }], { a: 0, b: 7 }));
    expect(committed.runLog.emptyStates.map(s => s.memberId)).toEqual(["a"]);
    expect(committed.runLog.exposureDebt).toEqual({ a: 1, b: 7 });
  });
});
