import { describe, expect, it } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

// Member and plan ids are any non-empty string (validate.ts), so an id may
// contain "|". The ledger's internal keys must not let ("a|b", "c") and
// ("a", "b|c") name the same plan or the same credited source.
describe("CapitalLedger internal keys", () => {
  it("does not let one member's attendance resolve another member's plan", () => {
    const ledger = new CapitalLedger();
    ledger.record({ id: "e1", t: 1000, type: "member_joined", member: "a|b", age: 30 });
    ledger.record({ id: "e2", t: 2000, type: "member_joined", member: "a", age: 30 });
    ledger.record({ id: "e3", t: 3000, type: "plan_accepted", member: "a|b", planId: "c", kind: "plan", startsAt: 10000 });
    // "a" never accepted a plan "b|c": no attendance credit, and the plan
    // record of "a|b" / "c" is not consumed by it.
    expect(
      ledger.record({ id: "e4", t: 4000, type: "plan_attended", member: "a", planId: "b|c", counterparts: [], verifiedBy: ["checkin"], origin: "engine", publicVenue: true }),
    ).toHaveLength(0);
    expect(
      ledger.record({ id: "e5", t: 5000, type: "plan_attended", member: "a|b", planId: "c", counterparts: [], verifiedBy: ["checkin"], origin: "engine", publicVenue: true }),
    ).toHaveLength(1);
  });

  it("credits a need answer whose member/need pair only looks like an earlier one", () => {
    const ledger = new CapitalLedger();
    ledger.record({ id: "e1", t: 1000, type: "member_joined", member: "a|b", age: 30 });
    ledger.record({ id: "e2", t: 2000, type: "member_joined", member: "a", age: 30 });
    expect(
      ledger.record({ id: "e3", t: 3000, type: "need_answered", member: "a|b", needId: "c", confirmedBy: "staff" }),
    ).toHaveLength(1);
    expect(
      ledger.record({ id: "e4", t: 4000, type: "need_answered", member: "a", needId: "b|c", confirmedBy: "staff" }),
    ).toHaveLength(1);
    // The same pair again still earns nothing.
    expect(
      ledger.record({ id: "e5", t: 5000, type: "need_answered", member: "a", needId: "b|c", confirmedBy: "staff" }),
    ).toHaveLength(0);
  });

  it("credits organizing whose organizer/plan pair only looks like an earlier one", () => {
    const ledger = new CapitalLedger();
    ledger.record({ id: "e1", t: 1000, type: "member_joined", member: "a|b", age: 30 });
    ledger.record({ id: "e2", t: 2000, type: "member_joined", member: "a", age: 30 });
    ledger.record({ id: "e3", t: 3000, type: "member_joined", member: "x", age: 30 });
    ledger.record({ id: "e4", t: 4000, type: "member_joined", member: "y", age: 30 });
    expect(
      ledger.record({ id: "e5", t: 5000, type: "organized", organizer: "a|b", planId: "c", publicVenue: true, recurring: false, attendees: ["x", "y"], label: "crew" }),
    ).toHaveLength(1);
    expect(
      ledger.record({ id: "e6", t: 6000, type: "organized", organizer: "a", planId: "b|c", publicVenue: true, recurring: false, attendees: ["x", "y"], label: "crew" }),
    ).toHaveLength(1);
  });
});
