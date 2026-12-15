import { describe, expect, test } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

describe("cap-removed-need-confirmer", () => {
  test("cap-removed-need-confirmer", () => {
    const mk = (removed: boolean) => { const L = new CapitalLedger(); L.record({ id: "j1", t: 0, type: "member_joined", member: "a", age: 30 }); L.record({ id: "j2", t: 1, type: "member_joined", member: "b", age: 30 }); if (removed) L.record({ id: "r1", t: 2, type: "member_removed", member: "b", reason: "other" } as never); return L.record({ id: "n1", t: 3, type: "need_answered", member: "a", needId: "need1", confirmedBy: "b" }).length; };
    expect(mk(true)).toBe(0);
    expect(mk(false)).toBe(1);
  });
});
