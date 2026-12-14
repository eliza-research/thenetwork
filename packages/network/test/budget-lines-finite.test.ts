import { describe, expect, it } from "vitest";
import { budgetLines } from "../service/cost.ts";

describe("budgetLines non-finite totals", () => {
  it("keeps every line finite when a total is NaN", () => {
    const lines = budgetLines({ ntwrk: Number.NaN, shared: 2 }, { daily: 10, byApp: { ntwrk: 5, shared: 5 } });
    for (const line of lines) {
      expect(Number.isFinite(line.usedUsd)).toBe(true);
      expect(Number.isFinite(line.share)).toBe(true);
    }
    expect(lines.find(l => l.scope === "ntwrk")).toEqual({ scope: "ntwrk", usedUsd: 0, budgetUsd: 5, share: 0 });
    expect(lines.find(l => l.scope === "total")).toEqual({ scope: "total", usedUsd: 2, budgetUsd: 10, share: 0.2 });
  });

  it("reads an infinite total as fully over budget, not Infinity", () => {
    const lines = budgetLines({ ntwrk: Number.POSITIVE_INFINITY }, { daily: 10, byApp: { ntwrk: 5 } });
    expect(lines.find(l => l.scope === "ntwrk")).toEqual({ scope: "ntwrk", usedUsd: 5, budgetUsd: 5, share: 1 });
    expect(lines.find(l => l.scope === "total")).toEqual({ scope: "total", usedUsd: 10, budgetUsd: 10, share: 1 });
  });

  it("keeps ordinary totals exact", () => {
    const lines = budgetLines({ ntwrk: 1.23456, shared: 0.5 }, { daily: 10, byApp: { ntwrk: 5 } });
    expect(lines.find(l => l.scope === "ntwrk")!.usedUsd).toBe(1.2346);
    expect(lines.find(l => l.scope === "total")!.share).toBeCloseTo(0.173456);
  });
});
