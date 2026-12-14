import { describe, expect, test } from "vitest";
import { computeProofOfWorkDigest } from "../src/compute-pool.ts";

describe("corp-compute-blank-activation-commitment", () => {
  test("corp-compute-blank-activation-commitment", () => {
    const base = { batchId: "b1", contributorId: "u1", modelName: "m", tokensProcessed: 10, challengeNonce: "nonce-1" }; expect(computeProofOfWorkDigest({ ...base, activationCommitment: "  " })).toBe(computeProofOfWorkDigest(base));
    expect(computeProofOfWorkDigest({ ...base, activationCommitment: "abc" })).not.toBe(computeProofOfWorkDigest(base));
  });
});
