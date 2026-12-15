import { describe, expect, test } from "vitest";
import { SelfEvolutionEngine } from "../src/self-evolution.ts";
import { DemandMiner } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-padded-member-k", () => {
  test("corp-demand-padded-member-k", () => {
    const miner = new DemandMiner({ engine: new SelfEvolutionEngine() });
    const signals = Array.from({ length: 25 }, (_, i) => ({ signalId: `s${i}`, topic: "boat clubs", city: "nyc", source: "supply_gap", memberId: i === 24 ? " m0 " : `m${i}`, memberAgeEvidence: { statedAge: 30 }, anonymizedSummary: "want boat clubs" }));
    const report = miner.mineQuarterlyMemos({ quarter: "2026-Q4", signals: signals as never });
    expect(report.proposals.length).toBe(0); expect(report.dropped[0]?.uniqueAdultCount).toBe(24);
  });
});
