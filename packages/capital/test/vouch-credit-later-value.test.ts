import { describe, expect, it } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

// spec/capitalLedger.md, "A vouch credit does not back-fill ineligible time": when eligibility
// returns, a later creditable value can complete the vouch.
describe("CapitalLedger vouch credit after eligibility returns", () => {
  it("writes the vouch credit on a later creditable value", () => {
    const ledger = new CapitalLedger();
    const day = 86_400_000;
    const t0 = Date.UTC(2026, 0, 1);
    ledger.record({ id: "joined:voucher", t: t0, type: "member_joined", member: "voucher", age: 30 });
    ledger.record({ id: "joined:provider", t: t0, type: "member_joined", member: "provider", age: 30 });
    ledger.record({ id: "joined:invitee", t: t0, type: "member_joined", member: "invitee", age: 30, vouchedBy: "voucher" });
    ledger.record({ id: "value:1", t: t0 + day, type: "value_received", member: "invitee", with: ["provider"], confirmedBy: ["provider"] });
    ledger.record({ id: "age:ineligible", t: t0 + 2 * day, type: "age_updated", member: "voucher", age: null });
    ledger.record({ id: "activated", t: t0 + 3 * day, type: "member_activated", member: "invitee" });
    ledger.record({ id: "age:eligible", t: t0 + 4 * day, type: "age_updated", member: "voucher", age: 30 });
    const out = ledger.record({ id: "value:2", t: t0 + 5 * day, type: "value_received", member: "invitee", with: ["provider"], confirmedBy: ["provider"] });

    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ category: "vouch", member: "voucher", amount: 10 });
  });
});
