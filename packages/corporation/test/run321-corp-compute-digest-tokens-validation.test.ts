import { describe, expect, test } from "vitest";
import { computeProofOfWorkDigest } from "../src/compute-pool.ts";

describe("corp-compute-digest-tokens-validation", () => {
  test("corp-compute-digest-tokens-validation", () => {
    const base = { batchId: "b1", contributorId: "c1", modelName: "m", challengeNonce: "n1" };
    expect(() => computeProofOfWorkDigest({ ...base, tokensProcessed: NaN })).toThrow();
    expect(() => computeProofOfWorkDigest({ ...base, tokensProcessed: 1.9 })).toThrow();
    expect(() => computeProofOfWorkDigest({ ...base, tokensProcessed: -5 })).toThrow();
    expect(computeProofOfWorkDigest({ ...base, tokensProcessed: 100 })).toHaveLength(48);
  });
});
