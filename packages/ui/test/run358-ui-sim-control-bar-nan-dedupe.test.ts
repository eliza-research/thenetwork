import { describe, expect, test } from "vitest";
import { SimControlBar } from "../src/components/console/SimControlBar.tsx";

describe("ui-sim-control-bar-nan-dedupe", () => {
  test("ui-sim-control-bar-nan-dedupe", () => {
    const bar = (safetyViolations: number) => JSON.stringify(SimControlBar({ running: false, onToggleRun: () => undefined, onStep: () => undefined, speed: "1x", onSpeedChange: () => undefined, scenarios: [], scenarioId: "s1", onScenarioChange: () => undefined, responseMode: "canned", onResponseModeChange: () => undefined, budgetSpentUsd: Number.NaN, budgetLimitUsd: 10, score: Number.NaN, safetyViolations } as never));
    expect(bar(Number.NaN)).toContain("Violations unknown");
    expect(bar(Number.NaN)).not.toContain("Safe · 0");
    expect(bar(Number.POSITIVE_INFINITY)).toContain("Violations unknown");
    expect(bar(0)).toContain("Safe · 0");
    expect(bar(3)).toContain("3 violations");
  });
});
