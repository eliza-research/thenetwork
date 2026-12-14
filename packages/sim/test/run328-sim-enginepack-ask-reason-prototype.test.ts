import { describe, expect, test } from "vitest";
import { slopEngineInput } from "../src/apps/slop/enginePack.ts";

describe("sim-enginepack-ask-reason-prototype", () => {
  test("sim-enginepack-ask-reason-prototype", () => {
    const snapshot = { now: 0, members: [], facets: [], intents: [], presence: [], edges: [], recentProposals: [], interactions: [], feedback: [], safetyHolds: [], asks: [{ memberId: "m1", at: 1, field: "toString" }, { memberId: "m1", at: 2, field: "distance" }] } as never; const input = slopEngineInput(snapshot); expect(input.recentAsks).toEqual([{ memberId: "m1", at: 2, reason: "slop_distance" }]);
  });
});
