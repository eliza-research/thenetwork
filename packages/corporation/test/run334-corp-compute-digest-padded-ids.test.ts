import { describe, expect, test } from "vitest";
import { computeProofOfWorkDigest } from "../src/compute-pool.ts";

describe("corp-compute-digest-padded-ids", () => {
  test("corp-compute-digest-padded-ids", () => {
    const base = { batchId: "b1", contributorId: "c1", modelName: "m1", tokensProcessed: 10, challengeNonce: "n1" };
    expect(computeProofOfWorkDigest({ ...base, batchId: "  b1  ", contributorId: " c1 ", modelName: " m1 " })).toBe(computeProofOfWorkDigest(base));
    expect(computeProofOfWorkDigest({ ...base, batchId: "b2" })).not.toBe(computeProofOfWorkDigest(base));
  });
});
