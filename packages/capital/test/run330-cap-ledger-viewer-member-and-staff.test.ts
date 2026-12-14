import { describe, expect, test } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

describe("cap-ledger-viewer-member-and-staff", () => {
  test("cap-ledger-viewer-member-and-staff", () => {
    const ledger = new CapitalLedger(); ledger.record({ id: "j1", t: 1, type: "member_joined", member: "m1", age: 30 }); ledger.entriesFor({ member: "m1", staff: "ops-1", role: "audit", reason: "check" } as never, "m1"); expect(ledger.audit()).toHaveLength(1);
    const plain = new CapitalLedger(); plain.record({ id: "j1", t: 1, type: "member_joined", member: "m1", age: 30 }); plain.entriesFor({ member: "m1" }, "m1"); expect(plain.audit()).toHaveLength(0);
  });
});
