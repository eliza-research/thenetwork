import { describe, expect, test } from "vitest";
import { SelfEvolutionEngine } from "../src/self-evolution.ts";
import { DemandMiner } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-blank-topic", () => {
  test("corp-demand-blank-topic", () => {
    const miner = new DemandMiner({ engine: new SelfEvolutionEngine() });
    const signals = Array.from({ length: 25 }, (_, i) => ({ signalId: `s${i}`, topic: "  ", city: "nyc", source: "supply_gap", memberId: `m${i}`, memberAgeEvidence: { statedAge: 30 }, anonymizedSummary: "want things" }));
    const report = miner.mineQuarterlyMemos({ quarter: "2026-Q4", signals: signals as never });
    expect(report.proposals.length).toBe(0);
  });
});
