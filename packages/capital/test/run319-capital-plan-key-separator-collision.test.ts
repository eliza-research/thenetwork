import { describe, expect, test } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

describe("capital-plan-key-separator-collision", () => {
  test("capital-plan-key-separator-collision", () => {
    const L = new CapitalLedger(); const t = 1_700_000_000_000;
    L.record({ id: "j1", t, type: "member_joined", member: "a|b", age: 30 });
    L.record({ id: "j2", t: t + 1, type: "member_joined", member: "a", age: 30 });
    L.record({ id: "p1", t: t + 2, type: "plan_accepted", member: "a|b", planId: "c", kind: "plan", startsAt: t + 100_000 });
    L.record({ id: "p2", t: t + 3, type: "plan_accepted", member: "a", planId: "b|c", kind: "plan", startsAt: t + 100_000 });
    L.record({ id: "p3", t: t + 4, type: "plan_confirmed", member: "a", planId: "b|c" });
    L.record({ id: "p4", t: t + 5, type: "plan_no_show", member: "a|b", planId: "c" });
    expect(L.balance("a|b")).toBe(0);
  });
});
