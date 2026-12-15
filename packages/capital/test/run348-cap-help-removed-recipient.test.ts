import { describe, expect, test } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

describe("cap-help-removed-recipient", () => {
  test("cap-help-removed-recipient", () => {
    const ledger = new CapitalLedger();
    ledger.record({ id: "j1", t: 1000, type: "member_joined", member: "helper", age: 30 } as never);
    ledger.record({ id: "j2", t: 1001, type: "member_joined", member: "gone", age: 30 } as never);
    ledger.record({ id: "h1", t: 1002, type: "help_given", helper: "helper", recipient: "gone", helpId: "help1" } as never);
    ledger.record({ id: "r1", t: 1003, type: "member_removed", member: "gone", reason: "left" } as never);
    ledger.record({ id: "c1", t: 1004, type: "help_confirmed", helpId: "help1", recipient: "gone", useful: true } as never);
    expect(ledger.balance("helper")).toBe(0);
  });
  test("run349 follow-up", () => {
    const ledger = new CapitalLedger();
    ledger.record({ id: "j1", t: 1000, type: "member_joined", member: "helper", age: 30 } as never);
    ledger.record({ id: "j2", t: 1001, type: "member_joined", member: "gone", age: 30 } as never);
    ledger.record({ id: "h1", t: 1002, type: "help_given", helper: "helper", recipient: "gone", helpId: "help1" } as never);
    ledger.record({ id: "r1", t: 1003, type: "member_removed", member: "gone", reason: "left" } as never);
    ledger.record({ id: "c1", t: 1004, type: "help_confirmed", helpId: "help1", recipient: "gone", useful: true } as never);
    ledger.record({ id: "j3", t: 1005, type: "member_joined", member: "gone", age: 30 } as never);
    ledger.record({ id: "c2", t: 1006, type: "help_confirmed", helpId: "help1", recipient: "gone", useful: true } as never);
    expect(ledger.balance("helper")).toBe(0);
    const ledger2 = new CapitalLedger();
    ledger2.record({ id: "j1", t: 1000, type: "member_joined", member: "helper", age: 30 } as never);
    ledger2.record({ id: "j2", t: 1001, type: "member_joined", member: "pal", age: 30 } as never);
    ledger2.record({ id: "h1", t: 1002, type: "help_given", helper: "helper", recipient: "pal", helpId: "help1" } as never);
    ledger2.record({ id: "r1", t: 1003, type: "member_removed", member: "helper", reason: "left" } as never);
    ledger2.record({ id: "c1", t: 1004, type: "help_confirmed", helpId: "help1", recipient: "pal", useful: true } as never);
    expect(ledger2.balance("helper")).toBe(0);
  });
});
