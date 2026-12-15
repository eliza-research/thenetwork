import { describe, expect, test } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

describe("cap-ties-reversed-credit", () => {
  test("cap-ties-reversed-credit", () => {
    const L = new CapitalLedger(); const t = 1700000000000;
    L.record({ id: "j1", t, type: "member_joined", member: "voucher", age: 30 });
    L.record({ id: "j2", t: t + 1, type: "member_joined", member: "provider", age: 30 });
    L.record({ id: "j3", t: t + 2, type: "member_joined", member: "invitee", age: 30, vouchedBy: "voucher" });
    L.record({ id: "h1", t: t + 3, type: "help_given", helpId: "help1", helper: "provider", recipient: "voucher" });
    L.record({ id: "h2", t: t + 4, type: "help_confirmed", helpId: "help1", recipient: "voucher", useful: true });
    L.record({ id: "f1", t: t + 5, type: "fraud_confirmed", members: ["provider", "voucher"] });
    L.record({ id: "a1", t: t + 6, type: "member_activated", member: "invitee" });
    L.record({ id: "v1", t: t + 7, type: "value_received", member: "invitee", with: ["provider"], confirmedBy: ["provider"] });
    expect(L.balance("voucher")).toBeGreaterThan(0);
  });
});
