import { describe, expect, it } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

describe("CapitalLedger period cap rounding", () => {
  it("does not round a fractional period cap up past the hard cap", () => {
    const ledger = new CapitalLedger({ antiGaming: { periodCap: 0.0006 } });
    const t = Date.UTC(2026, 0, 1);
    ledger.record({ id: "joined", t, type: "member_joined", member: "m", age: 30 });
    const [entry] = ledger.record({ id: "review", t: t + 1, type: "review_completed", member: "m", items: 5 });
    expect(entry?.amount).toBe(0.0006);
    expect(ledger.balance("m")).toBeLessThanOrEqual(0.0006);
  });
});
