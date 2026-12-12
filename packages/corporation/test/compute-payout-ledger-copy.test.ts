import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { Rng } from "../../core/src/rng.ts";
import { ComputePoolEngine } from "../src/compute-pool.ts";

describe("compute payout ledger copies", () => {
  test("mutating handed-out payouts does not rewrite the ledger total", () => {
    const clock = new SimClock(Date.UTC(2026, 11, 13, 5, 0, 0));
    const pool = new ComputePoolEngine({ clock, rng: new Rng("compute-ledger-copy") });
    const assigned = pool.assignBatch({
      contributorId: "adult_compute_1",
      contributorAge: 30,
      tier: "WebGPU",
      hasMemberPii: false,
      hasMinorData: false,
      rewardCents: 500,
    });
    expect(assigned.ok).toBe(true);
    if (!assigned.ok) return;
    const batchId = assigned.batch.batchId;
    expect(pool.verifyBatch(batchId, { toplocHash: assigned.batch.expectedToplocHash }).ok).toBe(true);
    const paid = pool.payBatch(batchId);
    expect(paid.ok).toBe(true);
    if (!paid.ok) return;

    const total = pool.getTotalPaidCents();
    expect(total).toBeGreaterThan(0);

    paid.payout.amountCents = 999_999;
    const ledger = pool.getPayoutLedger() as { amountCents: number }[];
    ledger[0]!.amountCents = 1;
    ledger.push({ amountCents: 999_999 });

    expect(pool.getTotalPaidCents()).toBe(total);
    expect(pool.getPayoutLedger()).toHaveLength(1);
    expect(pool.getPayoutLedger()[0]!.amountCents).toBe(total);
  });
});
