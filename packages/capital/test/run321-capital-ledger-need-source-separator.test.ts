import { describe, expect, test } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

describe("capital-ledger-need-source-separator", () => {
  test("capital-ledger-need-source-separator", () => {
    const L = new CapitalLedger();
    L.record({ id: "j1", t: 0, type: "member_joined", member: "a|b", age: 30 });
    L.record({ id: "j2", t: 0, type: "member_joined", member: "a", age: 30 });
    expect(L.record({ id: "n1", t: 1, type: "need_answered", member: "a|b", needId: "c", confirmedBy: "staff" }).length).toBe(1);
    expect(L.record({ id: "n2", t: 2, type: "need_answered", member: "a", needId: "b|c", confirmedBy: "staff" }).length).toBe(1);
  });
});
