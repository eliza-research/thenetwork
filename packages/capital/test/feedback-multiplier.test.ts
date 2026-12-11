import { describe, expect, it } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

// spec/contributionHistory.md, "Show verified acts a page at a time"
describe("CapitalLedger feedback multiplier", () => {
  it("records feedback when the period cap reduced the attendance credit to zero", () => {
    const ledger = new CapitalLedger();
    const day = 86_400_000;
    const t0 = Date.UTC(2026, 0, 1, 17);
    ledger.record({ id: "joined:owner", t: t0, type: "member_joined", member: "owner", age: 30 });
    ledger.record({ id: "joined:provider", t: t0, type: "member_joined", member: "provider", age: 30 });
    for (let i = 0; i < 12; i++) {
      ledger.record({ id: `review:${i}`, t: t0 + (i + 1) * day, type: "review_completed", member: "owner", items: 5 });
    }
    const t = t0 + 13 * day;
    ledger.record({ id: "accepted", t, type: "plan_accepted", member: "owner", planId: "plan", kind: "plan", startsAt: t + day });
    const [attendance] = ledger.record({
      id: "attended", t: t + 1, type: "plan_attended", member: "owner", planId: "plan",
      counterparts: ["provider"], verifiedBy: ["checkin"], origin: "engine", publicVenue: true,
    });
    const feedback = ledger.record({ id: "feedback", t: t + 2, type: "feedback_given", member: "owner", planId: "plan" });

    expect(attendance).toMatchObject({ category: "attendance", amount: 0, multiplier: 1 });
    expect(feedback).toHaveLength(1);
    expect(feedback[0]).toMatchObject({ category: "feedback", sign: 1, amount: 0 });
  });
});
