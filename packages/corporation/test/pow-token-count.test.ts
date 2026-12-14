import { describe, expect, test } from "vitest";
import { computeProofOfWorkDigest } from "../src/compute-pool.ts";

const base = { batchId: "b1", contributorId: "c1", modelName: "m1", challengeNonce: "n1" };

describe("computeProofOfWorkDigest token count", () => {
  test("impossible token counts are rejected instead of truncated into the digest", () => {
    expect(() => computeProofOfWorkDigest({ ...base, tokensProcessed: 10.9 })).toThrow(RangeError);
    expect(() => computeProofOfWorkDigest({ ...base, tokensProcessed: -5 })).toThrow(RangeError);
    expect(() => computeProofOfWorkDigest({ ...base, tokensProcessed: Number.NaN })).toThrow(RangeError);
    expect(() => computeProofOfWorkDigest({ ...base, tokensProcessed: Number.POSITIVE_INFINITY })).toThrow(RangeError);
  });
  test("whole token counts still digest deterministically", () => {
    expect(computeProofOfWorkDigest({ ...base, tokensProcessed: 10 })).toBe(computeProofOfWorkDigest({ ...base, tokensProcessed: 10 }));
    expect(computeProofOfWorkDigest({ ...base, tokensProcessed: 10 })).not.toBe(computeProofOfWorkDigest({ ...base, tokensProcessed: 11 }));
    expect(computeProofOfWorkDigest({ ...base, tokensProcessed: 0 })).toHaveLength(48);
  });
});
