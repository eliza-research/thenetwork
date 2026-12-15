import { describe, expect, test } from "vitest";
import { SelfEvolutionEngine } from "../src/self-evolution.ts";
import { DemandMiner } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-quarter-blank", () => {
  test("corp-demand-quarter-blank", () => {
    const miner = new DemandMiner({ engine: new SelfEvolutionEngine() });
    expect(() => miner.mineQuarterlyMemos({ quarter: "  ", signals: [] })).toThrow("quarter");
    expect(miner.mineQuarterlyMemos({ quarter: " 2026-Q4 ", signals: [] }).quarter).toBe("2026-Q4");
  });
});
