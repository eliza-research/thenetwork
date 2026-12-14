import { describe, expect, test } from "vitest";
import { DEFAULT_PURPOSE_TRUST_CLAUSES, LEDGER_ACCOUNT_NAMES } from "../src/treasury.ts";

describe("ledger names/trust clauses", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(LEDGER_ACCOUNT_NAMES)).toBe(true);
    expect(Object.isFrozen(DEFAULT_PURPOSE_TRUST_CLAUSES)).toBe(true);
  });
});
