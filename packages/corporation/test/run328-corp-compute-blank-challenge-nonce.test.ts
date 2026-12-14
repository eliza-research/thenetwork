import { describe, expect, test } from "vitest";
import { computeProofOfWorkDigest } from "../src/compute-pool.ts";

describe("corp-compute-blank-challenge-nonce", () => {
  test("corp-compute-blank-challenge-nonce", () => {
    expect(() => computeProofOfWorkDigest({ batchId: "b1", contributorId: "c1", modelName: "m1", tokensProcessed: 10, challengeNonce: "  " })).toThrow("nonce");
    expect(computeProofOfWorkDigest({ batchId: "b1", contributorId: "c1", modelName: "m1", tokensProcessed: 10, challengeNonce: "n1" })).toMatch(/^[0-9a-f]{48}$/);
  });
});
