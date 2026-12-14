import { describe, expect, test } from "vitest";
import { DemandMiner } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-tam-duplicate-member", () => {
  test("corp-demand-tam-duplicate-member", () => {
    const engine = { clusterDemand: () => ({ ok: true, proposal: {} }) }; const miner = new DemandMiner({ engine } as never); const signals = Array.from({ length: 25 }, (_, i) => ({ signalId: `s${i}`, topic: "coaching", city: "nyc", source: "member", memberId: `m${i}`, memberAgeEvidence: { personId: `m${i}`, statedAge: 30 }, anonymizedSummary: "wants coaching" })); signals.push({ ...signals[0], signalId: "dup", estimatedMonthlyValueUsd: 10000 }); const report = miner.mineQuarterlyMemos({ quarter: "2026Q4", signals } as never); expect(report.proposals[0]?.estimatedAnnualTamUsd).toBe(25 * 12 * 12);
    expect(report.proposals[0]?.uniqueAdultCount).toBe(25);
  });
});
