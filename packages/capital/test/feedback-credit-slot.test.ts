import { describe, expect, it } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

describe("CapitalLedger feedback credit slot", () => {
  it("does not burn the one feedback when the member cannot earn at that moment", () => {
    const ledger = new CapitalLedger();
    const t0 = Date.UTC(2026, 0, 1, 17);
    ledger.record({ id: "joined:owner", t: t0, type: "member_joined", member: "owner", age: 30 });
    ledger.record({ id: "joined:provider", t: t0, type: "member_joined", member: "provider", age: 30 });
    ledger.record({ id: "accepted", t: t0 + 1, type: "plan_accepted", member: "owner", planId: "plan", kind: "plan", startsAt: t0 + 2 });
    const attended = ledger.record({
      id: "attended", t: t0 + 3, type: "plan_attended", member: "owner", planId: "plan",
      counterparts: ["provider"], verifiedBy: ["checkin"], origin: "engine", publicVenue: true,
    });
    expect(attended).toHaveLength(1);

    // Age becomes unknown after attending: the member cannot earn, so this
    // feedback writes no entry and must not spend the plan's one feedback.
    ledger.record({ id: "age-unknown", t: t0 + 4, type: "age_updated", member: "owner", age: null });
    expect(ledger.record({ id: "feedback-early", t: t0 + 5, type: "feedback_given", member: "owner", planId: "plan" })).toHaveLength(0);

    ledger.record({ id: "age-known", t: t0 + 6, type: "age_updated", member: "owner", age: 30 });
    const feedback = ledger.record({ id: "feedback", t: t0 + 7, type: "feedback_given", member: "owner", planId: "plan" });
    expect(feedback).toHaveLength(1);
    expect(feedback[0]).toMatchObject({ category: "feedback", sign: 1 });
    expect(feedback[0]!.amount).toBeGreaterThan(0);

    // The slot is spent once the credit is written: a second feedback earns nothing.
    expect(ledger.record({ id: "feedback-again", t: t0 + 8, type: "feedback_given", member: "owner", planId: "plan" })).toHaveLength(0);
  });
});
