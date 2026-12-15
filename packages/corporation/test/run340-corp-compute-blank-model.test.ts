import { describe, expect, test } from "vitest";
import { computeProofOfWorkDigest } from "../src/compute-pool.ts";

describe("corp-compute-blank-model", () => {
  test("corp-compute-blank-model", () => {
    expect(() => computeProofOfWorkDigest({ batchId: "b1", contributorId: "c1", modelName: "  ", tokensProcessed: 10, challengeNonce: "n1" })).toThrow("model name");
    expect(computeProofOfWorkDigest({ batchId: "b1", contributorId: "c1", modelName: "m1", tokensProcessed: 10, challengeNonce: "n1" }).length).toBe(48);
  });
});
