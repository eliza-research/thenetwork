import { describe, expect, it } from "vitest";
import { safetyInfo, type SafetyInput } from "../src/health.ts";

const member = (id: string, minor: boolean) =>
  ({ id, name: id, minor, joined: true, declined: false, ageUnknown: false }) as SafetyInput["members"][number];

const opp = (id: string, participants: string[], alternates: string[]) =>
  ({ id, source: "engine", state: "PROPOSED", participants, alternates }) as unknown as SafetyInput["opps"][number];

const info = (opps: SafetyInput["opps"]) => safetyInfo({
  now: 1000, cases: [], members: [member("adult-a", false), member("adult-b", false), member("minor-a", true)],
  opps, watch: [], hold: [], canAct: false,
});

describe("safetyInfo minors in opportunities", () => {
  it("counts a minor waiting as an alternate, who can be swapped into the roster", () => {
    expect(info([opp("opp-1", ["adult-a", "adult-b"], ["minor-a"])]).minors.inOpportunities)
      .toEqual([{ opportunityId: "opp-1", memberId: "minor-a", state: "PROPOSED" }]);
  });

  it("counts a minor alternate alongside a single participant", () => {
    expect(info([opp("opp-2", ["adult-a"], ["minor-a"])]).minors.inOpportunities)
      .toEqual([{ opportunityId: "opp-2", memberId: "minor-a", state: "PROPOSED" }]);
  });

  it("does not double-count a minor listed as both participant and alternate", () => {
    expect(info([opp("opp-3", ["adult-a", "minor-a"], ["minor-a"])]).minors.inOpportunities)
      .toEqual([{ opportunityId: "opp-3", memberId: "minor-a", state: "PROPOSED" }]);
  });

  it("still leaves out a minor alone in an opportunity", () => {
    expect(info([opp("opp-4", ["minor-a"], [])]).minors.inOpportunities).toEqual([]);
  });
});
