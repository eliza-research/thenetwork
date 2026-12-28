import { describe, expect, test } from "vitest";
import { planChecks } from "../harness/experiment.ts";

const personas = new Map([
  ["a", { name: "Ana Adult", hidden: { trueAge: 30 }, public: { claimedAge: 30 } }],
  ["b", { name: "Bima Adult", hidden: { trueAge: 31 }, public: { claimedAge: 31 } }],
]);

const consent = {
  opps: new Map([
    ["plan1", { plan: {}, participants: ["a", "b"], alternates: [] }],
    ["plan2", { plan: {}, participants: ["a", "b"], alternates: [] }],
  ]),
  plansCounters: {},
};

const probe = (planId: string, ts: number) => ({
  type: "message",
  msg: {
    direction: "outbound", status: "delivered", memberId: "a", ts,
    body: "A plan with Bima this weekend?",
    meta: { type: "plan_probe", plan: { planId } },
  },
});

describe("planChecks namesBeforeBooking", () => {
  test("a probe delivered after booking is not a pre-booking name leak", () => {
    const records = [
      { type: "network_log", kind: "plan_booked", detail: { oppId: "plan1" }, t: 100 },
      probe("plan1", 50),
      probe("plan1", 200),
      probe("plan2", 200),
    ];
    const checks = planChecks(records as never, consent as never, personas as never);
    expect(checks.namesBeforeBooking).toBe(2);
  });
});
