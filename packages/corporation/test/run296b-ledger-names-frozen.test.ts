import { describe, expect, test } from "vitest";
import { DEFAULT_PURPOSE_TRUST_CLAUSES, LEDGER_ACCOUNT_NAMES } from "../src/treasury.ts";

describe("ledger account names and purpose-trust clauses are frozen", () => {
  test("rewriting the exports does not redirect treasury writes or the clause gate", () => {
    expect(Object.isFrozen(LEDGER_ACCOUNT_NAMES)).toBe(true);
    expect(Object.isFrozen(DEFAULT_PURPOSE_TRUST_CLAUSES)).toBe(true);
    expect(() => { (LEDGER_ACCOUNT_NAMES as Record<string, string>).CashOperating = "attacker_account"; }).toThrow();
    expect(() => { (DEFAULT_PURPOSE_TRUST_CLAUSES as { zeroPayToRank: boolean }).zeroPayToRank = false; }).toThrow();
    expect(LEDGER_ACCOUNT_NAMES.CashOperating).toBe("cash_operating");
    expect(DEFAULT_PURPOSE_TRUST_CLAUSES.zeroPayToRank).toBe(true);
  });
});
