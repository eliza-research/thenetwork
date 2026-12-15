import { describe, expect, test } from "vitest";
import { ComputePoolEngine } from "../src/compute-pool.ts";

describe("corp-compute-ledger-copy", () => {
  test("corp-compute-ledger-copy", () => {
    const engine = new ComputePoolEngine();
    const ledger = engine.getPayoutLedger() as any[];
    ledger.push({ payoutId: "fake", batchId: "b", contributorId: "c", tier: "WebGPU", amountCents: 999, currency: "USD", paidAtMs: 0 });
    expect(engine.getTotalPaidCents()).toBe(0);
    expect(engine.getPayoutLedger()).toHaveLength(0);
  });
});
