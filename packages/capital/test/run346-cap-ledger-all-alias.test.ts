import { describe, expect, test } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

describe("cap-ledger-all-alias", () => {
  test("cap-ledger-all-alias", () => {
    const ledger = new CapitalLedger();
    ledger.record({ id: "j1", t: 1000, type: "member_joined", member: "a", age: 30 } as never);
    ledger.record({ id: "r1", t: 2000, type: "review_completed", member: "a", items: 3 } as never);
    const before = ledger.balance("a");
    expect(before).toBeGreaterThan(0);
    for (const e of ledger.all()) (e as { amount: number }).amount = 9999;
    expect(ledger.balance("a")).toBe(before);
  });
});
