import { describe, expect, it } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

// spec/capitalLedger.md, "A reversal adds a new entry for the original owner": the original
// entry stays in the log, and confirmed fraud reverses a credit when a named member confirmed
// or participated in it. Participation is read from the entry's provenance lists, so those
// lists must not change after the entry is written.
describe("CapitalLedger entry provenance immutability", () => {
  it("keeps a credit's provenance lists unchanged after the entry is handed out", () => {
    const ledger = new CapitalLedger();
    const t0 = Date.UTC(2026, 0, 1, 17);
    ledger.record({ id: "joined:helper", t: t0, type: "member_joined", member: "helper", age: 30 });
    ledger.record({ id: "joined:recipient", t: t0, type: "member_joined", member: "recipient", age: 30 });
    ledger.record({ id: "help:given", t: t0 + 1, type: "help_given", helpId: "h1", helper: "helper", recipient: "recipient" });
    const [help] = ledger.record({ id: "help:confirmed", t: t0 + 2, type: "help_confirmed", helpId: "h1", recipient: "recipient", useful: true });
    expect(help).toMatchObject({ category: "help", sign: 1 });
    expect(help!.provenance.counterparts).toEqual(["recipient"]);
    expect(help!.provenance.confirmedBy).toEqual(["recipient"]);
    expect(Object.isFrozen(help!.provenance.counterparts)).toBe(true);
    expect(Object.isFrozen(help!.provenance.confirmedBy)).toBe(true);

    // The entry object handed back by record() is the stored entry. Clearing its
    // provenance lists must not rewrite the stored history.
    expect(() => { help!.provenance.counterparts.length = 0; }).toThrow(TypeError);
    expect(() => { help!.provenance.confirmedBy.length = 0; }).toThrow(TypeError);
    const stored = ledger.all().find(e => e.id === help!.id)!;
    expect(stored.provenance.counterparts).toEqual(["recipient"]);
    expect(stored.provenance.confirmedBy).toEqual(["recipient"]);

    // Confirmed fraud naming the recipient still reverses the help credit: the
    // recipient's participation is read from the unchanged provenance.
    ledger.record({ id: "fraud", t: t0 + 3, type: "fraud_confirmed", members: ["helper", "recipient"] });
    expect(ledger.isReversed(help!.id)).toBe(true);
  });

  it("freezes the verification list of an attendance entry", () => {
    const ledger = new CapitalLedger();
    const t0 = Date.UTC(2026, 0, 1, 17);
    const day = 86_400_000;
    ledger.record({ id: "joined:owner", t: t0, type: "member_joined", member: "owner", age: 30 });
    ledger.record({ id: "joined:provider", t: t0, type: "member_joined", member: "provider", age: 30 });
    ledger.record({ id: "accepted", t: t0 + 1, type: "plan_accepted", member: "owner", planId: "plan", kind: "plan", startsAt: t0 + day });
    const [attendance] = ledger.record({
      id: "attended", t: t0 + 2, type: "plan_attended", member: "owner", planId: "plan",
      counterparts: ["provider"], verifiedBy: ["checkin"], origin: "organizer", publicVenue: true,
    });
    expect(attendance).toMatchObject({ category: "attendance", sign: 1 });
    expect(attendance!.provenance.verification).toEqual(["checkin"]);
    expect(Object.isFrozen(attendance!.provenance.verification)).toBe(true);
    expect(() => { attendance!.provenance.verification!.push("counterpart"); }).toThrow(TypeError);
    expect(attendance!.provenance.verification).toEqual(["checkin"]);
  });
});
