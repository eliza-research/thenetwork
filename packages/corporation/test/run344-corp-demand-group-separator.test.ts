import { describe, expect, test } from "vitest";
import { DemandMiner } from "../src/self-evolution/demand-miner.ts"; import { SelfEvolutionEngine } from "../src/self-evolution.ts";

describe("corp-demand-group-separator", () => {
  test("corp-demand-group-separator", () => {
    const miner = new DemandMiner({ engine: new SelfEvolutionEngine() } as never);
    const sig = (memberId: string, city: string, topic: string) => ({ memberId, topic, city, anonymizedSummary: "wants it", memberAgeEvidence: { personId: memberId, statedAge: 30 } });
    const signals = [sig("m1", "nyc::chess", "club"), sig("m2", "nyc", "chess::club")];
    const report = miner.mineQuarterlyDemand({ quarter: "2026Q1", signals } as never);
    expect(report.dropped).toHaveLength(2);
  });
});
