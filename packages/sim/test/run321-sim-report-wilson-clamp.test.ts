import { describe, expect, test } from "vitest";
import { formatJourneyMarkdownReport } from "../src/journeys/report.ts";

describe("sim-report-wilson-clamp", () => {
  test("sim-report-wilson-clamp", () => {
    const summary = { mode: "offline", seed: 1, elapsedMs: 1, digest: "d", cohortCount: 1, stylesCovered: 0, ageBracketsCovered: 0, clarityBandsCovered: 0, strataCovered: 0, channelsCovered: 0, passedJourneys: 12, totalJourneys: 10, totalLeaks: 0, totalRankingLeaks: 0, telemetry: {}, llmGradedCount: 0, llmRubricPassCount: 0, outcomes: [] } as never;
    const report = formatJourneyMarkdownReport(summary, { command: "sim" });
    expect(report).not.toContain("NaN");
    expect(report).toContain("12/10");
  });
});
