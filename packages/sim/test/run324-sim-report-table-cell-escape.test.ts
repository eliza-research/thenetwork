import { describe, expect, test } from "vitest";
import { formatJourneyMarkdownReport } from "../src/journeys/report.ts";

describe("sim-report-table-cell-escape", () => {
  test("sim-report-table-cell-escape", () => {
    const outcome = { id: "j|1", title: "t", category: "clarity_band", channel: "sms", pass: true, checks: [], transcript: [], leakCount: 0, rankingLeakCount: 0, summary: "a\nb|c" };
    const summary = { mode: "offline", seed: 1, elapsedMs: 1, digest: "d", cohortCount: 1, stylesCovered: 0, ageBracketsCovered: 0, clarityBandsCovered: 0, strataCovered: 0, channelsCovered: 0, passedJourneys: 1, totalJourneys: 1, totalLeaks: 0, totalRankingLeaks: 0, telemetry: { llmCalls: 0, llmCacheHits: 0, llmCacheMisses: 0, llmCacheCoalesced: 0, promptTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, completionTokens: 0, reasoningTokens: 0, costMicro: 0, fallbackCount: 0, budgetExhausted: false }, outcomes: [outcome] } as never;
    expect(formatJourneyMarkdownReport(summary, { command: "sim" })).toContain("| j/1 | clarity_band | sms | PASS | 0 | a/b/c |");
  });
});
