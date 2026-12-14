import { describe, expect, test } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

describe("cap-ledger-cfg-frozen", () => {
  test("cap-ledger-cfg-frozen", () => {
    const ledger = new CapitalLedger(); expect(Object.isFrozen(ledger.cfg)).toBe(true); expect(Object.isFrozen(ledger.cfg.credit)).toBe(true); expect(Object.isFrozen(ledger.cfg.levers.effortThresholds)).toBe(true);
    expect(ledger.cfg.credit.vouch).toBe(10);
  });
});
