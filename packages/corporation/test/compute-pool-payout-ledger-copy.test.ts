import { describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { ComputePoolEngine } from "../src/compute-pool.ts";

const START_MS = Date.UTC(2026, 10, 1, 14, 0, 0);

describe("compute pool payout ledger copies", () => {
  it("mutating the returned payout or ledger does not rewrite recorded payouts", () => {
    const engine = new ComputePoolEngine({ clock: new SimClock(START_MS) });
    const assigned = engine.assignBatch({
      contributorId: "contrib_1", contributorAge: 30, tier: "WebGPU",
      hasMemberPii: false, hasMinorData: false, rewardCents: 500, tokensProcessed: 10_000,
    });
    expect(assigned.ok).toBe(true);
    if (!assigned.ok) return;
    const verified = engine.verifyBatch(assigned.batch.batchId, {
      toplocHash: assigned.batch.expectedToplocHash,
    });
    expect(verified.ok).toBe(true);
    const paid = engine.payBatch(assigned.batch.batchId);
    expect(paid.ok).toBe(true);
    if (!paid.ok) return;

    const recordedCents = paid.payout.amountCents;
    expect(recordedCents).toBeGreaterThan(0);
    expect(engine.getTotalPaidCents()).toBe(recordedCents);

    paid.payout.amountCents = 999_999;
    const ledger = engine.getPayoutLedger() as unknown as Array<Record<string, unknown>>;
    ledger[0]!.amountCents = 1;
    ledger.push({ payoutId: "fake", amountCents: 777_777 });

    expect(engine.getPayoutLedger()).toHaveLength(1);
    expect(engine.getPayoutLedger()[0]!.amountCents).toBe(recordedCents);
    expect(engine.getTotalPaidCents()).toBe(recordedCents);
  });
});
