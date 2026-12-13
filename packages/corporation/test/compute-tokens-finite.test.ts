import { describe, expect, it } from "vitest";
import { ComputePoolEngine } from "../src/compute-pool.ts";
describe("compute batch tokens", () => {
  it("stores a positive whole token count on a non-finite reading", () => {
    const engine = new ComputePoolEngine();
    const result = engine.assignBatch({
      contributorId: "c1", contributorAge: 30, tier: "WebGPU",
      hasMemberPii: false, hasMinorData: false, rewardCents: 100,
      tokensProcessed: Number.NaN,
    } as never);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.batch.tokensProcessed).toBe(1);
  });
});
