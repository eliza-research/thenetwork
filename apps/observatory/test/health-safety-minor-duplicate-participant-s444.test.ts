import { describe, expect, test } from "vitest";
import { safetyInfo } from "../src/health.ts";

describe("safety console minor opportunities", () => {
  test("a duplicated participant listing lists the minor once per opportunity", () => {
    const info = safetyInfo({
      now: 0, cases: [], watch: [], hold: [], canAct: false,
      members: [{ id: "minor1", name: "Minor", minor: true, joined: true, declined: false }],
      opps: [{ id: "opp1", source: "engine", state: "PROPOSED", participants: ["minor1", "minor1", "adult1"] }],
    } as never);
    expect(info.minors.inOpportunities).toEqual([{ opportunityId: "opp1", memberId: "minor1", state: "PROPOSED" }]);
  });
});
