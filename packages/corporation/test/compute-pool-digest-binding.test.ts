import { describe, expect, it } from "vitest";
import { computeProofOfWorkDigest } from "../src/compute-pool.ts";

describe("compute-pool proof digest binding", () => {
  const base = {
    modelName: "qwen3-32b-open",
    tokensProcessed: 10_000,
    challengeNonce: "pow_challenge",
    activationCommitment: "act_commitment",
  };

  it("tuples that colon-join to the same string get different digests", () => {
    const a = computeProofOfWorkDigest({ ...base, batchId: "cmp:1", contributorId: "alice" });
    const b = computeProofOfWorkDigest({ ...base, batchId: "cmp", contributorId: "1:alice" });
    expect(a).not.toBe(b);
    // A colon inside the model name shifts boundaries the same way.
    const c = computeProofOfWorkDigest({ ...base, batchId: "cmp", contributorId: "alice", modelName: "llama3:8b" });
    const d = computeProofOfWorkDigest({ ...base, batchId: "cmp", contributorId: "alice:llama3", modelName: "8b" });
    expect(c).not.toBe(d);
  });

  it("identical inputs stay deterministic and distinct fields still matter", () => {
    const a = computeProofOfWorkDigest({ ...base, batchId: "cmp_1", contributorId: "alice" });
    expect(computeProofOfWorkDigest({ ...base, batchId: "cmp_1", contributorId: "alice" })).toBe(a);
    expect(computeProofOfWorkDigest({ ...base, batchId: "cmp_1", contributorId: "bob" })).not.toBe(a);
    expect(computeProofOfWorkDigest({ ...base, batchId: "cmp_1", contributorId: "alice", tokensProcessed: 10_001 })).not.toBe(a);
  });
});
