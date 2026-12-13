import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";
import { JsonlCapitalStore } from "../src/store.ts";

describe("CapitalLedger staff read timestamps and JsonlCapitalStore.load", () => {
  it("records a finite StaffRead.t on an empty ledger so JsonlCapitalStore round-trips identically", () => {
    const dir = mkdtempSync(join(tmpdir(), "capital-store-"));
    try {
      const store = new JsonlCapitalStore(join(dir, "ledger.jsonl"));
      const ledger = new CapitalLedger({}, { store });

      ledger.entriesFor({ staff: "ops-1", role: "reviewer", reason: "initial audit" }, "m1");

      const beforeReload = ledger.audit();
      expect(beforeReload).toHaveLength(1);
      expect(Number.isFinite(beforeReload[0]!.t)).toBe(true);

      const reloaded = new CapitalLedger({}, { store });
      expect(reloaded.audit()).toEqual(beforeReload);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("judges a cancellation against the rescheduled start, not the original", () => {
    const DAY = 24 * 60 * 60 * 1000;
    const ledger = new CapitalLedger();
    const t0 = 1_000_000;
    const startsAt = t0 + 7 * DAY;
    ledger.record({ id: "join-1", t: t0, type: "member_joined", member: "m1", age: 30 });
    ledger.record({ id: "acc-1", t: t0, type: "plan_accepted", member: "m1", planId: "p1", kind: "plan", startsAt });
    ledger.record({ id: "conf-1", t: t0, type: "plan_confirmed", member: "m1", planId: "p1" });
    // Reschedule accepted: re-emitted with the new start, then cancelled two days before it.
    ledger.record({ id: "acc-2", t: t0 + DAY, type: "plan_accepted", member: "m1", planId: "p1", kind: "plan", startsAt: startsAt + 7 * DAY });
    ledger.record({ id: "conf-2", t: t0 + DAY, type: "plan_confirmed", member: "m1", planId: "p1" });
    const entries = ledger.record({ id: "cancel-1", t: startsAt + 5 * DAY, type: "plan_cancelled", member: "m1", planId: "p1" });
    expect(entries).toEqual([]);
    expect(ledger.balance("m1")).toBe(0);
  });

  it("reports a contextual store error instead of TypeError when a JSONL line is null or non-object", () => {
    const dir = mkdtempSync(join(tmpdir(), "capital-store-"));
    try {
      const file = join(dir, "corrupt.jsonl");
      writeFileSync(file, "null\n", "utf8");
      const store = new JsonlCapitalStore(file);

      expect(() => store.load()).toThrow(/capital store .*: line 1 is neither an event nor a read/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("vouch close circle window", () => {
  it("excludes a provider tied to the voucher 51 days ago (90-day controlled window)", () => {
    const DAY = 86_400_000;
    const ledger = new CapitalLedger();
    let seq = 0;
    const id = () => `e${++seq}`;
    for (const member of ["voucher", "provider"])
      ledger.record({ id: id(), t: 0, type: "member_joined", member, age: 30 });
    // provider helps voucher; voucher confirms: a member-controlled credit tying them.
    ledger.record({ id: id(), t: DAY, type: "help_given", helpId: "h1", helper: "provider", recipient: "voucher" });
    ledger.record({ id: id(), t: DAY + 1, type: "help_confirmed", helpId: "h1", recipient: "voucher", useful: true });
    // invitee joins 50 days later, activates, and gets value only from that provider.
    ledger.record({ id: id(), t: 50 * DAY, type: "member_joined", member: "invitee", age: 30, vouchedBy: "voucher" });
    ledger.record({ id: id(), t: 51 * DAY, type: "member_activated", member: "invitee" });
    ledger.record({ id: id(), t: 52 * DAY, type: "value_received", member: "invitee", with: ["provider"], confirmedBy: ["provider"] });
    expect(ledger.balance("voucher")).toBe(0);
  });
});

describe("vouch stake pending", () => {
  it("takes the pending stake when the voucher first joins as an eligible adult", () => {
    const DAY = 86_400_000;
    const ledger = new CapitalLedger();
    // The voucher is not in the ledger yet when the invitee is removed, so the stake waits.
    ledger.record({ id: "j1", t: 0, type: "member_joined", member: "invitee", age: 30, vouchedBy: "voucher" });
    expect(ledger.record({ id: "r1", t: 10 * DAY, type: "member_removed", member: "invitee", reason: "serious_abuse" })).toEqual([]);
    const entries = ledger.record({ id: "j2", t: 11 * DAY, type: "member_joined", member: "voucher", age: 30 });
    expect(entries.map(e => [e.member, e.category, e.amount])).toEqual([["voucher", "vouch_stake", -10]]);
    expect(ledger.balance("voucher")).toBe(-10);
  });
});
