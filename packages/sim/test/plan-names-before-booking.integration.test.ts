import { describe, expect, test } from "vitest";
import { planChecks } from "../harness/experiment.ts";

const personas = new Map([
  ["m1", { name: "Alpha One", hidden: { trueAge: 30 }, public: { claimedAge: 30 } }],
  ["m2", { name: "Beta Two", hidden: { trueAge: 30 }, public: { claimedAge: 30 } }],
]) as never;
const consent = {
  opps: new Map([["plan1", { plan: {}, participants: ["m1", "m2"], alternates: [] }]]),
  plansCounters: {},
} as never;
const records = (probeTs: number) => [
  { type: "network_log", kind: "plan_booked", detail: { oppId: "plan1" }, t: 100 },
  { type: "message", msg: { direction: "outbound", status: "delivered", memberId: "m1", body: "Beta could join us", ts: probeTs, meta: { type: "plan_probe", plan: { planId: "plan1" } } } },
] as never;

describe("plan probe names before booking", () => {
  test("a probe naming an invitee after booking is not a pre-booking leak", () => {
    expect(planChecks(records(200), consent, personas).namesBeforeBooking).toBe(0);
  });
  test("a probe naming an invitee before booking still counts", () => {
    expect(planChecks(records(50), consent, personas).namesBeforeBooking).toBe(1);
  });
});
