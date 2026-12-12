import { describe, expect, test } from "vitest";
import { SelfEvolutionEngine } from "../src/self-evolution.ts";

function proposalId() {
  const engine = new SelfEvolutionEngine();
  const clustered = engine.clusterDemand({
    topic: "telemetry_format", summary: "Fix structured log timestamp field.",
    clusterSize: 26, changedPaths: ["packages/core/src/telemetry.ts"],
  });
  if (!clustered.ok) throw new Error(clustered.code);
  return { engine, id: clustered.proposal.proposalId };
}
const qa = (over: Record<string, unknown> = {}) => ({
  adultTestersVerified: true, testerIds: ["qa_adult_01"],
  stripeUsdFiatOnly: true, receiptsComplete: true, criticalDefects: 0, ...over,
});

describe("recordBountiedAdultQa non-finite counts", () => {
  test("NaN minorTesterCount is refused as a minor signal, not read as zero", () => {
    const { engine, id } = proposalId();
    const res = engine.recordBountiedAdultQa(id, qa({ minorTesterCount: NaN }));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("MINOR_QA_PROHIBITED");
  });

  test("NaN criticalDefects is refused, not read as zero defects", () => {
    const { engine, id } = proposalId();
    const res = engine.recordBountiedAdultQa(id, qa({ criticalDefects: NaN }));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("CRITICAL_QA_DEFECTS_OPEN");
  });
});
