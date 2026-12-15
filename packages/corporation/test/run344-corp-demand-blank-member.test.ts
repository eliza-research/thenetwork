import { describe, expect, test } from "vitest";
import { DemandMiner } from "../src/self-evolution/demand-miner.ts"; import { SelfEvolutionEngine } from "../src/self-evolution.ts";

describe("corp-demand-blank-member", () => {
  test("corp-demand-blank-member", () => {
    const miner = new DemandMiner({ engine: new SelfEvolutionEngine() } as never);
    const sig = (memberId: string) => ({ memberId, topic: "chess", city: "nyc", anonymizedSummary: "wants chess", memberAgeEvidence: { personId: memberId || "adult-x", statedAge: 30 } });
    const signals = [...Array.from({ length: 24 }, (_, i) => sig(`m${i}`)), sig("  ")];
    const report = miner.mineQuarterlyDemand({ quarter: "2026Q1", signals } as never);
    expect(report.proposals).toHaveLength(0);
    expect(report.dropped[0]?.uniqueAdultCount).toBe(24);
    const report2 = miner.mineQuarterlyDemand({ quarter: "2026Q1", signals: [...Array.from({ length: 24 }, (_, i) => sig(`m${i}`)), sig("\u200B"), sig("\u2060")] } as never);
    expect(report2.proposals).toHaveLength(0);
    expect(report2.dropped[0]?.uniqueAdultCount).toBe(24);
  });
});
