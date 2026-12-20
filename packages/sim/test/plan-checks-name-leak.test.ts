import { describe, expect, it } from "vitest";
import type { RunRecord } from "@thenetwork/core";
import { planChecks } from "../harness/experiment.ts";

const personas = new Map([
  ["a", { name: "Ann Lee", hidden: { trueAge: 30 }, public: { claimedAge: 30 } }],
  ["b", { name: "Mary-Jane O'Brien", hidden: { trueAge: 31 }, public: { claimedAge: 31 } }],
]);
const consent = {
  opps: new Map([["plan1", { plan: {}, participants: ["a", "b"], alternates: [] }]]),
  plansCounters: {},
};
const probe = (body: string) => [{
  type: "message",
  msg: {
    id: "m1", ts: 0, direction: "outbound", status: "delivered", memberId: "a", body,
    meta: { type: "plan_probe", plan: { planId: "plan1" } },
  },
}] as unknown as RunRecord[];
const namesBefore = (body: string) =>
  planChecks(probe(body), consent as never, personas as never).namesBeforeBooking;

describe("planChecks names before booking", () => {
  it("counts a hyphenated or apostrophised invitee name in a plan probe", () => {
    expect(namesBefore("Mary-Jane might come along")).toBe(1);
    expect(namesBefore("O'Brien might come along")).toBe(1);
  });

  it("does not count a clean probe or the recipient's own name", () => {
    expect(namesBefore("Someone might come along")).toBe(0);
    expect(namesBefore("Ann, someone might come along")).toBe(0);
  });
});
