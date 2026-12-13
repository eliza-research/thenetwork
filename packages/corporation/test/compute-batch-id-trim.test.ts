import { describe, expect, test } from "vitest";
import { ComputePoolEngine } from "../src/compute-pool.ts";

const input = (batchId?: string) => ({
  batchId, contributorId: " adult_1 ", contributorAge: 30, tier: "WebGPU" as const,
  hasMemberPii: false, hasMinorData: false, rewardCents: 100,
});

describe("compute batch id trimming", () => {
  test("a padded id is stored trimmed and cannot be re-assigned unpadded", () => {
    const engine = new ComputePoolEngine();
    const first = engine.assignBatch(input(" b1 "));
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.batch.batchId).toBe("b1");
      expect(first.batch.contributorId).toBe("adult_1");
    }
    expect(engine.getBatch(" b1 ")?.batchId).toBe("b1");
    const dup = engine.assignBatch(input("b1"));
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.code).toBe("DUPLICATE_BATCH_ID");
  });
  test("a blank explicit id generates a usable id", () => {
    const engine = new ComputePoolEngine();
    const out = engine.assignBatch(input("   "));
    expect(out.ok).toBe(true);
    if (out.ok) expect(out.batch.batchId.trim().length).toBeGreaterThan(0);
  });
});
