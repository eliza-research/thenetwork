import { describe, expect, it } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";
import { organizingReach, vouchCapacity } from "../src/levers.ts";

const DAY = 86_400_000;
const t0 = Date.UTC(2026, 0, 1);

function ledgerWithRingCredit() {
  const ledger = new CapitalLedger();
  ledger.record({ id: "joined:a", t: t0, type: "member_joined", member: "a", age: 30 });
  ledger.record({ id: "joined:b", t: t0, type: "member_joined", member: "b", age: 30 });
  ledger.record({ id: "help:given", t: t0 + 1, type: "help_given", helper: "a", recipient: "b", helpId: "help" });
  ledger.record({ id: "help:confirmed", t: t0 + 2, type: "help_confirmed", helpId: "help", recipient: "b", useful: true });
  return ledger;
}

describe("CapitalLedger deferred fraud penalty", () => {
  it("takes the fraud penalty when eligibility returns instead of losing it", () => {
    const ledger = ledgerWithRingCredit();
    ledger.record({ id: "age:unknown", t: t0 + 3, type: "age_updated", member: "a", age: null });

    const fraud = ledger.record({ id: "fraud", t: t0 + 4, type: "fraud_confirmed", members: ["a", "b"] });
    // The credit is clawed back now; the ineligible member gets no penalty entry yet.
    expect(fraud.filter(e => e.member === "a").map(e => e.category)).toEqual(["clawback"]);

    const restored = ledger.record({ id: "age:adult", t: t0 + 7 * DAY, type: "age_updated", member: "a", age: 30 });
    expect(restored).toMatchObject([{ member: "a", category: "fraud", amount: -10 }]);
    expect(ledger.balance("a")).toBe(-10);
    // The penalty entry drives the 90-day lever lock, as for an immediately eligible member.
    expect(vouchCapacity(ledger.internalEntries("a"), t0 + 7 * DAY)).toBe(0);
    expect(organizingReach(ledger.internalEntries("a"), t0 + 7 * DAY).max).toBe(4);
  });

  it("does not take a second penalty inside the period after eligibility returns", () => {
    const ledger = ledgerWithRingCredit();
    ledger.record({ id: "fraud:1", t: t0 + 3, type: "fraud_confirmed", members: ["a", "b"] });
    ledger.record({ id: "age:unknown", t: t0 + 4, type: "age_updated", member: "a", age: null });
    ledger.record({ id: "fraud:2", t: t0 + 5, type: "fraud_confirmed", members: ["a", "b"] });
    const restored = ledger.record({ id: "age:adult", t: t0 + 6, type: "age_updated", member: "a", age: 30 });

    expect(restored).toEqual([]);
    expect(ledger.all().filter(e => e.member === "a" && e.category === "fraud")).toHaveLength(1);
  });
});
