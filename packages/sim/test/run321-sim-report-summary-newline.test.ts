import { describe, expect, test } from "vitest";
import { formatJourneyMarkdownReport } from "../src/journeys/report.ts";

describe("sim-report-summary-newline", () => {
  test("sim-report-summary-newline", () => {
    const outcome = { id: "j1", title: "t", category: "clarity_band", channel: "sms", pass: true, checks: [], transcript: [], leakCount: 0, rankingLeakCount: 0, summary: "first\nsecond | third" };
    const summary = { mode: "offline", seed: 1, elapsedMs: 1, digest: "d", cohortCount: 1, stylesCovered: 0, ageBracketsCovered: 0, clarityBandsCovered: 0, strataCovered: 0, channelsCovered: 0, passedJourneys: 1, totalJourneys: 1, totalLeaks: 0, totalRankingLeaks: 0, telemetry: {}, llmGradedCount: 0, llmRubricPassCount: 0, outcomes: [outcome] } as never;
    const report = formatJourneyMarkdownReport(summary, { command: "sim" });
    expect(report).toContain("first second third");
    expect(report).not.toContain("first\nsecond");
  });
});
