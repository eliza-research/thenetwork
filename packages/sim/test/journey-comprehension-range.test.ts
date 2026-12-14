import { describe, expect, test } from "vitest";
import { emptySignals } from "../src/journeys/channels.ts";
import { SPEAKING_STYLES } from "../src/journeys/cast.ts";
import { evaluateJourneySignals } from "../src/journeys/judge.ts";

const evaluate = (stats: Record<string, { passed: number; total: number }>) => {
  const signals = emptySignals();
  for (const [style, stat] of Object.entries(stats)) {
    signals.comprehensionByStyle[style as never] = { ...stat, wrongGenderOrRedlineParses: 0 };
  }
  return evaluateJourneySignals({
    mode: "offline",
    seed: 1,
    personasCount: 1,
    traces: [],
    signals,
    replayCacheHitRate: 1,
    budgetBreaches: 0,
    elapsedMs: 0,
  });
};

describe("evaluateJourneySignals comprehension", () => {
  test("an impossible comprehension count stays a rate", () => {
    const [first, second] = SPEAKING_STYLES;
    const report = evaluate({
      [first!]: { passed: 20, total: 10 },
      [second!]: { passed: Number.NaN, total: 10 },
    });
    expect(report.overallComprehension).toBeLessThanOrEqual(1);
    expect(report.overallComprehension).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(report.overallComprehension)).toBe(true);
  });

  test("readable comprehension counts keep their rate and worst style", () => {
    const [first, second] = SPEAKING_STYLES;
    const report = evaluate({
      [first!]: { passed: 9, total: 10 },
      [second!]: { passed: 5, total: 10 },
    });
    expect(report.overallComprehension).toBeCloseTo(14 / 20);
    expect(report.worstStyleComprehension.style).toBe(second);
  });
});
