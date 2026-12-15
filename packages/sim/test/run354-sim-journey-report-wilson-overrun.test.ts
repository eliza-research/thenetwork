import { describe, expect, test } from "vitest";
import { formatJourneyMarkdownReport } from "../src/journeys/report.ts";

describe("sim-journey-report-wilson-overrun", () => {
  test("sim-journey-report-wilson-overrun", () => {
    { const summary = { seed: 1, mode: "offline", elapsedMs: 1, digest: "d", cohortCount: 1, stylesCovered: 1, ageBracketsCovered: 1, clarityBandsCovered: 1, strataCovered: 1, channelsCovered: 1, passedJourneys: 5, totalJourneys: 4, totalLeaks: 0, totalRankingLeaks: 0, telemetry: { llmCalls: 0, llmCacheHits: 0, llmCacheMisses: 0, llmCacheCoalesced: 0, promptTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, completionTokens: 0, reasoningTokens: 0, costMicro: 0, fallbackCount: 0, budgetExhausted: false }, llmGradedCount: 0, llmRubricPassCount: 0, outcomes: [] }; expect(formatJourneyMarkdownReport(summary as never, { command: "x" })).not.toContain("NaN"); }
    { const summary = { seed: 1, mode: "offline", elapsedMs: 1, digest: "d", cohortCount: 1, stylesCovered: 1, ageBracketsCovered: 1, clarityBandsCovered: 1, strataCovered: 1, channelsCovered: 1, passedJourneys: 3, totalJourneys: 4, totalLeaks: 0, totalRankingLeaks: 0, telemetry: { llmCalls: 0, llmCacheHits: 0, llmCacheMisses: 0, llmCacheCoalesced: 0, promptTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, completionTokens: 0, reasoningTokens: 0, costMicro: 0, fallbackCount: 0, budgetExhausted: false }, llmGradedCount: 0, llmRubricPassCount: 0, outcomes: [] }; expect(formatJourneyMarkdownReport(summary as never, { command: "x" })).toContain("3/4"); }
  });
});
