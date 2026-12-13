import { describe, expect, it } from "vitest";
import { computeProofOfWorkDigest } from "../src/compute-pool.ts";
describe("computeProofOfWorkDigest framing", () => {
  it("distinguishes colon-shifted ids", () => {
    const a = computeProofOfWorkDigest({ batchId: "a:b", contributorId: "c", modelName: "m", tokensProcessed: 10, challengeNonce: "n" });
    const b = computeProofOfWorkDigest({ batchId: "a", contributorId: "b:c", modelName: "m", tokensProcessed: 10, challengeNonce: "n" });
    expect(a).not.toBe(b);
    expect(a).toBe(computeProofOfWorkDigest({ batchId: "a:b", contributorId: "c", modelName: "m", tokensProcessed: 10, challengeNonce: "n" }));
  });
});
