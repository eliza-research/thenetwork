import { describe, expect, test } from "vitest";
import { ComputePoolEngine, computeProofOfWorkDigest } from "../src/compute-pool.ts";

describe("corp-compute-deterministic-omitted", () => {
  test("corp-compute-deterministic-omitted", () => {
    const engine = new ComputePoolEngine();
    const assigned: any = engine.assignBatch({ batchId: "b1", contributorId: "c1", contributorAge: 30, tier: "WebGPU", hasMemberPii: false, hasMinorData: false, rewardCents: 100, challengeNonce: "nonce1", expectedToplocHash: "hash1" } as never);
    expect(assigned.ok).toBe(true);
    expect(engine.verifyBatch("b1", { toplocHash: "hash1" }).ok).toBe(false);
    const engine2 = new ComputePoolEngine();
    engine2.assignBatch({ batchId: "b1", contributorId: "c1", contributorAge: 30, tier: "WebGPU", hasMemberPii: false, hasMinorData: false, rewardCents: 100, challengeNonce: "nonce1", expectedToplocHash: "hash1" } as never);
    expect(engine2.verifyBatch("b1", { toplocHash: "hash1", deterministicCheckPassed: true }).ok).toBe(true);
  });
});
