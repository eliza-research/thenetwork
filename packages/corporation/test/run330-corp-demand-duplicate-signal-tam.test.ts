import { describe, expect, test } from "vitest";
import { DemandMiner } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-duplicate-signal-tam", () => {
  test("corp-demand-duplicate-signal-tam", () => {
    const miner = new DemandMiner({ ageAuthority: { assertAdult: () => ({ ok: true }) }, engine: { clusterDemand: () => ({ ok: true, proposal: {} }) } } as never); const sig = (i: number) => ({ signalId: `s${i}`, topic: "quiet coworking", city: "nyc", source: "member", memberId: `m${i}`, memberAgeEvidence: {}, anonymizedSummary: "wants quiet coworking nearby", estimatedMonthlyValueUsd: 10 }); const signals = Array.from({ length: 25 }, (_, i) => sig(i)); const report = miner.mineQuarterlyMemos({ quarter: "2026Q4", signals: [...signals, sig(0)] as never }); expect(report.proposals[0]?.uniqueAdultCount).toBe(25); expect(report.proposals[0]?.estimatedAnnualTamUsd).toBe(3000);
    const miner2 = new DemandMiner({ ageAuthority: { assertAdult: () => ({ ok: true }) }, engine: { clusterDemand: () => ({ ok: true, proposal: {} }) } } as never); const report2 = miner2.mineQuarterlyMemos({ quarter: "2026Q4", signals: Array.from({ length: 25 }, (_, i) => sig(i)) as never }); expect(report2.proposals[0]?.estimatedAnnualTamUsd).toBe(3000);
  });
});
