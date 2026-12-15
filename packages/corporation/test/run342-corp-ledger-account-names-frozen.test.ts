import { describe, expect, test } from "vitest";
import { LEDGER_ACCOUNT_NAMES } from "../src/treasury.ts";

describe("corp-ledger-account-names-frozen", () => {
  test("corp-ledger-account-names-frozen", () => {
    expect(Object.isFrozen(LEDGER_ACCOUNT_NAMES)).toBe(true);
    expect(LEDGER_ACCOUNT_NAMES.CashOperating).toBe("cash_operating");
  });
});
