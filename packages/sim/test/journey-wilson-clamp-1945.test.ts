import { expect, test } from "vitest";
import { formatJourneyMarkdownReport, type JourneySimSummary } from "../src/journeys/report.ts";

const summary = (passedJourneys: number, totalJourneys: number): JourneySimSummary => ({
  seed: 1, mode: "offline", elapsedMs: 1, digest: "d", cohortCount: 1, stylesCovered: 0,
  ageBracketsCovered: 0, clarityBandsCovered: 0, strataCovered: 0, channelsCovered: 0,
  passedJourneys, totalJourneys, totalLeaks: 0, totalRankingLeaks: 0,
  telemetry: {} as JourneySimSummary["telemetry"], llmGradedCount: 0, llmRubricPassCount: 0, outcomes: [],
});

test("pass counts outside the total clamp instead of printing NaN", () => {
  const over = formatJourneyMarkdownReport(summary(12, 10), { command: "test" });
  expect(over).not.toContain("NaN");
  expect(over).toContain("100.0%]");
  const under = formatJourneyMarkdownReport(summary(-3, 10), { command: "test" });
  expect(under).not.toContain("NaN");
  expect(under).toContain("[0.0%");
});
