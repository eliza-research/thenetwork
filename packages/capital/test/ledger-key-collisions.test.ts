import { describe, expect, it } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

let seq = 0;
const join = (ledger: CapitalLedger, member: string, t: number) =>
  ledger.record({ type: "member_joined", id: `join-${seq++}`, t, member, age: 30 });

describe("ledger keys with '|' in ids", () => {
  it("credits both members whose plan keys would collide when joined with '|''", () => {
    const ledger = new CapitalLedger();
    join(ledger, "a|b", 1);
    join(ledger, "a", 2);
    join(ledger, "peer", 3);
    ledger.record({ type: "plan_accepted", kind: "plan", id: "accept-1", t: 4, member: "a|b", planId: "c", startsAt: 100 });
    ledger.record({ type: "plan_accepted", kind: "plan", id: "accept-2", t: 5, member: "a", planId: "b|c", startsAt: 100 });
    ledger.record({ type: "plan_attended", id: "attend-1", t: 6, member: "a|b", planId: "c", counterparts: ["peer"], verifiedBy: ["checkin"], origin: "engine", publicVenue: true });
    ledger.record({ type: "plan_attended", id: "attend-2", t: 7, member: "a", planId: "b|c", counterparts: ["peer"], verifiedBy: ["checkin"], origin: "engine", publicVenue: true });
    expect(ledger.balance("a|b")).toBeGreaterThan(0);
    expect(ledger.balance("a")).toBeGreaterThan(0);
  });

  it("credits distinct need and organized slots, but still blocks same-pair repeats", () => {
    const ledger = new CapitalLedger();
    join(ledger, "a|b", 1);
    join(ledger, "a", 2);
    for (const [i, member] of ["o1", "o2", "o3", "o4", "o5"].entries()) join(ledger, member, 3 + i);
    const need = (id: string, t: number, member: string, needId: string) =>
      ledger.record({ type: "need_answered", id, t, member, needId, confirmedBy: "staff", label: "need" });
    need("need-1", 10, "a|b", "c");
    need("need-2", 11, "a", "b|c");
    expect(ledger.balance("a|b")).toBeGreaterThan(0);
    expect(ledger.balance("a")).toBeGreaterThan(0);
    const afterNeeds = [ledger.balance("a|b"), ledger.balance("a")];
    need("need-3", 12, "a|b", "c");
    need("need-4", 13, "a", "b|c");
    expect([ledger.balance("a|b"), ledger.balance("a")]).toEqual(afterNeeds);
    const organized = (id: string, t: number, organizer: string, planId: string) =>
      ledger.record({
        type: "organized",
        id,
        t,
        organizer,
        planId,
        label: "gathering",
        attendees: ["o1", "o2", "o3", "o4", "o5"],
        publicVenue: true,
        recurring: false,
      });
    organized("org-1", 14, "a|b", "c");
    organized("org-2", 15, "a", "b|c");
    expect(ledger.balance("a|b")).toBeGreaterThan(afterNeeds[0] ?? 0);
    expect(ledger.balance("a")).toBeGreaterThan(afterNeeds[1] ?? 0);
    const afterOrganized = [ledger.balance("a|b"), ledger.balance("a")];
    organized("org-3", 16, "a|b", "c");
    organized("org-4", 17, "a", "b|c");
    expect([ledger.balance("a|b"), ledger.balance("a")]).toEqual(afterOrganized);
  });
});
