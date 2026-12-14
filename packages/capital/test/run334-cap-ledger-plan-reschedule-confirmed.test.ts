import { describe, expect, test } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

describe("cap-ledger-plan-reschedule-confirmed", () => {
  test("cap-ledger-plan-reschedule-confirmed", () => {
    const ledger = new CapitalLedger(); ledger.record({ id: "j1", t: 0, type: "member_joined", member: "m1", age: 30 });
    ledger.record({ id: "a1", t: 0, type: "plan_accepted", member: "m1", planId: "p1", kind: "plan", startsAt: 36_000_000 }); ledger.record({ id: "c1", t: 1, type: "plan_confirmed", member: "m1", planId: "p1" });
    ledger.record({ id: "a2", t: 2, type: "plan_accepted", member: "m1", planId: "p1", kind: "plan", startsAt: 3_600_000 }); ledger.record({ id: "x1", t: 7_200_000, type: "plan_cancelled", member: "m1", planId: "p1" });
    expect(ledger.entriesFor({ member: "m1" }, "m1")).toEqual([]);
  });
});
