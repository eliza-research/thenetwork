import { describe, expect, test } from "vitest";
import { computeProofOfWorkDigest } from "../src/compute-pool.ts";

describe("corp-compute-digest-blank-ids", () => {
  test("corp-compute-digest-blank-ids", () => {
    const base = { batchId: "b1", contributorId: "c1", modelName: "m1", tokensProcessed: 10, challengeNonce: "n1" }; expect(() => computeProofOfWorkDigest({ ...base, batchId: " " })).toThrow(/blank/); expect(() => computeProofOfWorkDigest({ ...base, contributorId: "" })).toThrow(/blank/); expect(() => computeProofOfWorkDigest({ ...base, modelName: "  " })).toThrow(/blank/);
    expect(computeProofOfWorkDigest(base)).toHaveLength(48); expect(() => computeProofOfWorkDigest({ ...base, challengeNonce: " " })).toThrow(/blank/); expect(computeProofOfWorkDigest({ ...base, batchId: "a:b", contributorId: "c" })).not.toBe(computeProofOfWorkDigest({ ...base, batchId: "a", contributorId: "b:c" }));
  });
});
