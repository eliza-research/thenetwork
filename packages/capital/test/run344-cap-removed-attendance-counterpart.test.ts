import { describe, expect, test } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

describe("cap-removed-attendance-counterpart", () => {
  test("cap-removed-attendance-counterpart", () => {
    const mk = (removed: boolean) => { const L = new CapitalLedger(); const t = 1700000000000; L.record({ id: "j1", t, type: "member_joined", member: "a", age: 30 }); L.record({ id: "j2", t: t + 1, type: "member_joined", member: "b", age: 30 }); L.record({ id: "p1", t: t + 2, type: "plan_accepted", member: "a", planId: "plan1", startsAt: t + 100000 }); if (removed) L.record({ id: "r1", t: t + 3, type: "member_removed", member: "b", reason: "other" } as never); return L.record({ id: "a1", t: t + 4, type: "plan_attended", member: "a", planId: "plan1", counterparts: ["b"], verifiedBy: ["counterpart"], origin: "member", publicVenue: true }).length; };
    expect(mk(true)).toBe(0);
    expect(mk(false)).toBe(1);
  });
});
