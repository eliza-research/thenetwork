import { describe, expect, test } from "vitest";
import { DemandMiner } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-age-evidence-subject", () => {
  test("corp-demand-age-evidence-subject", () => {
    const engine = { clusterDemand: () => ({ ok: true, proposal: {} }) }; const miner = new DemandMiner({ engine } as never); const signals = Array.from({ length: 25 }, (_, i) => ({ signalId: `s${i}`, topic: "coaching", city: "nyc", source: "member", memberId: `m${i}`, memberAgeEvidence: { personId: "someone-else", statedAge: 30 }, anonymizedSummary: "wants coaching" })); const report = miner.mineQuarterlyMemos({ quarter: "2026Q4", signals } as never); expect(report.proposals).toEqual([]); expect(report.dropped.length).toBe(1);
    const good = signals.map((s, i) => ({ ...s, memberAgeEvidence: { personId: `m${i}`, statedAge: 30 } })); expect(miner.mineQuarterlyMemos({ quarter: "2026Q4", signals: good } as never).proposals.length).toBe(1);
  });
});
