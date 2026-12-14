import { describe, expect, test } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

describe("capital-safety-flag-nonserious", () => {
  test("capital-safety-flag-nonserious", () => {
    const L = new CapitalLedger(); const t = 1_700_000_000_000;
    L.record({ id: "j1", t, type: "member_joined", member: "voucher", age: 30 });
    L.record({ id: "j2", t: t + 1, type: "member_joined", member: "provider", age: 30 });
    L.record({ id: "j3", t: t + 2, type: "member_joined", member: "invitee", age: 30, vouchedBy: "voucher" });
    L.record({ id: "s1", t: t + 3, type: "safety_flag", member: "invitee", serious: false });
    L.record({ id: "a1", t: t + 4, type: "member_activated", member: "invitee" });
    L.record({ id: "v1", t: t + 5, type: "value_received", member: "invitee", with: ["provider"], confirmedBy: ["provider"] });
    expect(L.balance("voucher")).toBeGreaterThan(0);
  });
});
