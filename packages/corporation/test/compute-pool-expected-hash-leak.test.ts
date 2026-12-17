import { describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { Rng } from "../../core/src/rng.ts";
import { ComputePoolEngine, computeProofOfWorkDigest } from "../src/compute-pool.ts";

describe("compute pool expected TOPLOC hash disclosure", () => {
  it("assign/get/list results never carry the expected proof digest", () => {
    const engine = new ComputePoolEngine({ clock: new SimClock(Date.UTC(2026, 10, 1)), rng: new Rng("cmp-leak") });
    const assigned = engine.assignBatch({
      contributorId: "contrib_1", contributorAge: 30, tier: "WebGPU",
      hasMemberPii: false, hasMinorData: false, rewardCents: 500,
    });
    expect(assigned.ok).toBe(true);
    if (!assigned.ok) return;
    // The expected digest is the verification secret: a reader who can see it
    // can submit it verbatim and collect the payout without doing the work.
    expect(assigned.batch).not.toHaveProperty("expectedToplocHash");
    expect(engine.getBatch(assigned.batch.batchId)).not.toHaveProperty("expectedToplocHash");
    expect(engine.listBatches()[0]).not.toHaveProperty("expectedToplocHash");
    // The legitimate worker path still verifies from the challenge fields.
    const pow = computeProofOfWorkDigest({
      batchId: assigned.batch.batchId,
      contributorId: assigned.batch.contributorId,
      modelName: assigned.batch.modelName,
      tokensProcessed: assigned.batch.tokensProcessed,
      challengeNonce: assigned.batch.challengeNonce,
      activationCommitment: assigned.batch.activationCommitment,
    });
    const verified = engine.verifyBatch(assigned.batch.batchId, { toplocHash: pow });
    expect(verified.ok).toBe(true);
    if (verified.ok) expect(verified.batch).not.toHaveProperty("expectedToplocHash");
    const paid = engine.payBatch(assigned.batch.batchId);
    expect(paid.ok).toBe(true);
    if (paid.ok) expect(paid.batch).not.toHaveProperty("expectedToplocHash");
  });
});
