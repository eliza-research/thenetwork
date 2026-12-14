import { describe, expect, it } from "vitest";
import { CapitalLedger } from "../src/ledger";

describe("CapitalLedger help_confirmed credit slot", () => {
  it("does not burn the help when the helper is not yet eligible", () => {
    const ledger = new CapitalLedger();
    ledger.record({ id: "e1", t: 1000, type: "member_joined", member: "helper", age: null });
    ledger.record({ id: "e2", t: 1000, type: "member_joined", member: "recipient", age: 30 });
    ledger.record({ id: "e3", t: 2000, type: "help_given", helpId: "h1", helper: "helper", recipient: "recipient" });
    expect(
      ledger.record({ id: "e4", t: 3000, type: "help_confirmed", helpId: "h1", recipient: "recipient", useful: true }),
    ).toHaveLength(0);
    ledger.record({ id: "e5", t: 4000, type: "age_updated", member: "helper", age: 25 });
    expect(
      ledger.record({ id: "e6", t: 5000, type: "help_confirmed", helpId: "h1", recipient: "recipient", useful: true }),
    ).toHaveLength(1);
    expect(ledger.balance("helper")).toBeGreaterThan(0);
    expect(
      ledger.record({ id: "e7", t: 6000, type: "help_confirmed", helpId: "h1", recipient: "recipient", useful: true }),
    ).toHaveLength(0);
  });

  it("a not-useful verdict still resolves the help for good", () => {
    const ledger = new CapitalLedger();
    ledger.record({ id: "e1", t: 1000, type: "member_joined", member: "helper", age: 30 });
    ledger.record({ id: "e2", t: 1000, type: "member_joined", member: "recipient", age: 30 });
    ledger.record({ id: "e3", t: 2000, type: "help_given", helpId: "h1", helper: "helper", recipient: "recipient" });
    expect(
      ledger.record({ id: "e4", t: 3000, type: "help_confirmed", helpId: "h1", recipient: "recipient", useful: false }),
    ).toHaveLength(0);
    expect(
      ledger.record({ id: "e5", t: 4000, type: "help_confirmed", helpId: "h1", recipient: "recipient", useful: true }),
    ).toHaveLength(0);
  });
});
