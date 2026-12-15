import { describe, expect, it } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

// spec/capitalLedger.md ("A vouch credit does not back-fill ineligible time"): when
// eligibility returns, "a later activation or later creditable value can complete the
// vouch". The value_received handler used to early-return once valueInWindow was set,
// so a later creditable value could never complete the vouch after the voucher's
// eligibility returned (issue #12135).
describe("vouch credit: later creditable value completes vouch after eligibility returns", () => {
  it("writes the vouch credit when a later value arrives after the voucher's eligibility returns", () => {
    const ledger = new CapitalLedger();
    // Voucher joins eligible; invitee joins vouched by the voucher; a provider joins eligible.
    ledger.record({ id: "e1", t: 1, type: "member_joined", member: "voucher", age: 30 });
    ledger.record({ id: "e2", t: 2, type: "member_joined", member: "invitee", age: 25, vouchedBy: "voucher" });
    ledger.record({ id: "e3", t: 3, type: "member_joined", member: "provider", age: 30 });
    // 1. Creditable value arrives while the invitee has not activated: counted, no credit yet.
    expect(ledger.record({ id: "e4", t: 4, type: "value_received", member: "invitee", with: ["provider"], confirmedBy: ["provider"] })).toHaveLength(0);
    // 2. The voucher becomes ineligible (unknown age fails closed).
    ledger.record({ id: "e5", t: 5, type: "age_updated", member: "voucher", age: null });
    // 3. The invitee activates — the voucher is still ineligible, so no credit.
    expect(ledger.record({ id: "e6", t: 6, type: "member_activated", member: "invitee" })).toHaveLength(0);
    // 4. The voucher's eligibility returns.
    ledger.record({ id: "e7", t: 7, type: "age_updated", member: "voucher", age: 30 });
    // 5. A later creditable value completes the vouch: exactly one vouch entry for the voucher.
    const entries = ledger.record({ id: "e8", t: 8, type: "value_received", member: "invitee", with: ["provider"], confirmedBy: ["provider"] });
    expect(entries.filter(e => e.category === "vouch")).toHaveLength(1);
    expect(ledger.balance("voucher")).toBeGreaterThan(0);
  });
});