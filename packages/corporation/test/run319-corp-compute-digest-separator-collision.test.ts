import { describe, expect, test } from "vitest";
import { computeProofOfWorkDigest } from "../src/compute-pool.ts";

describe("corp-compute-digest-separator-collision", () => {
  test("corp-compute-digest-separator-collision", () => {
    const a = computeProofOfWorkDigest({ batchId: "a:b", contributorId: "c", modelName: "m", tokensProcessed: 10, challengeNonce: "n" });
    const b = computeProofOfWorkDigest({ batchId: "a", contributorId: "b:c", modelName: "m", tokensProcessed: 10, challengeNonce: "n" });
    expect(a).not.toBe(b);
    expect(() => computeProofOfWorkDigest({ batchId: "a", contributorId: "c", modelName: "m", tokensProcessed: 1.5, challengeNonce: "n" })).toThrow();
  });
});
