import { describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { ComputePoolEngine } from "../src/compute-pool.ts";

const START_MS = Date.UTC(2026, 10, 1, 14, 0, 0);
const base = {
  contributorId: "contrib_1", contributorAge: 30, tier: "WebGPU" as const,
  hasMemberPii: false, hasMinorData: false, rewardCents: 500,
};

describe("compute pool non-finite amounts", () => {
  it("rejects Infinity reward and NaN tokens, then assigns a valid batch", () => {
    const engine = new ComputePoolEngine({ clock: new SimClock(START_MS) });
    expect(engine.assignBatch({ ...base, rewardCents: Infinity }).ok).toBe(false);
    expect(engine.assignBatch({ ...base, tokensProcessed: NaN }).ok).toBe(false);
    expect(engine.assignBatch({ ...base, tokensProcessed: Infinity }).ok).toBe(false);
    const good = engine.assignBatch({ ...base, tokensProcessed: 10_000 });
    expect(good.ok).toBe(true);
    if (good.ok) {
      expect(good.batch.tokensProcessed).toBe(10_000);
      expect(Number.isFinite(good.batch.state.rewardCents)).toBe(true);
    }
    expect(engine.getTotalPaidCents()).toBe(0);
  });
});

describe("compute pool payout ledger isolation", () => {
  it("mutating the returned payout or ledger does not rewrite settled payouts", () => {
    const engine = new ComputePoolEngine({ clock: new SimClock(START_MS) });
    const assigned = engine.assignBatch({ ...base, tokensProcessed: 10_000 });
    expect(assigned.ok).toBe(true);
    if (!assigned.ok) return;
    const verified = engine.verifyBatch(assigned.batch.batchId, {
      toplocHash: assigned.batch.expectedToplocHash,
    });
    expect(verified.ok).toBe(true);
    const paid = engine.payBatch(assigned.batch.batchId);
    expect(paid.ok).toBe(true);
    if (!paid.ok) return;
    expect(paid.payout.amountCents).toBe(500);

    paid.payout.amountCents = 999_999;
    const ledger = engine.getPayoutLedger() as { amountCents: number }[];
    ledger[0]!.amountCents = 1;
    ledger.push({ amountCents: 123_456 });

    expect(engine.getPayoutLedger()).toHaveLength(1);
    expect(engine.getPayoutLedger()[0]!.amountCents).toBe(500);
    expect(engine.getTotalPaidCents()).toBe(500);
  });
});
