import { describe, expect, test } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

describe("capital-ledger-audit-copy-rows", () => {
  test("capital-ledger-audit-copy-rows", () => {
    const ledger = new CapitalLedger(); (ledger as never as { staffReads: unknown[] }).staffReads.push({ t: 1, staff: "s", role: "r", reason: "check", member: "m" }); const rows = ledger.audit(); expect(Object.isFrozen(rows[0])).toBe(true);
    const ledger2 = new CapitalLedger(); expect(ledger2.audit()).toEqual([]);
  });
});
