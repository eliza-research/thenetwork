import { describe, expect, test } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-removal-merged-banned", () => {
  test("cap-validate-removal-merged-banned", () => {
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "member_removed", "member": "a", "reason": "merged"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "member_removed", "member": "a", "reason": "banned"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "member_removed", "member": "a", "reason": "bogus_value"})).toBe("reason");
    const bannedAfterAbuse = new CapitalLedger();
    bannedAfterAbuse.record({ id: "j1", t: 1, type: "member_joined", member: "voucher", age: 30 });
    bannedAfterAbuse.record({ id: "j2", t: 2, type: "member_joined", member: "invitee", age: 30, vouchedBy: "voucher" });
    bannedAfterAbuse.record({ id: "a1", t: 3, type: "abuse_confirmed", member: "invitee", kind: "scam" });
    bannedAfterAbuse.record({ id: "r1", t: 4, type: "member_removed", member: "invitee", reason: "banned" });
    expect(bannedAfterAbuse.all().some(e => e.member === "voucher" && e.category === "vouch_stake" && e.amount < 0)).toBe(true);
    const bannedNoAbuse = new CapitalLedger();
    bannedNoAbuse.record({ id: "j1", t: 1, type: "member_joined", member: "voucher", age: 30 });
    bannedNoAbuse.record({ id: "j2", t: 2, type: "member_joined", member: "invitee", age: 30, vouchedBy: "voucher" });
    bannedNoAbuse.record({ id: "r1", t: 3, type: "member_removed", member: "invitee", reason: "banned" });
    expect(bannedNoAbuse.all().some(e => e.category === "vouch_stake")).toBe(false);
  });
});
