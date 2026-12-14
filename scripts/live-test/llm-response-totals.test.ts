import { describe, expect, test } from "vitest";
import { summarizeLlmResponses } from "./probes.ts";

const response = (usage: Record<string, number>, costMicro: number, latencyMs: number) =>
  ({ usage, costMicro, latencyMs }) as never;

describe("summarizeLlmResponses", () => {
  test("an unreadable usage count does not poison the totals", () => {
    const summary = summarizeLlmResponses([
      response(
        { promptTokens: Number.NaN, cachedPromptTokens: 50, completionTokens: -5, reasoningTokens: Number.POSITIVE_INFINITY },
        Number.POSITIVE_INFINITY,
        Number.NaN,
      ),
      response({ promptTokens: 100, cachedPromptTokens: 25, completionTokens: 10, reasoningTokens: 2 }, 500_000, 200),
    ]);
    expect(summary.promptTokens).toBe(100);
    expect(summary.cachedPromptTokens).toBe(75);
    expect(summary.completionTokens).toBe(10);
    expect(summary.reasoningTokens).toBe(2);
    expect(summary.costMicro).toBe(500_000);
    expect(summary.costUsd).toBe(0.5);
    expect(summary.latencyMsAvg).toBe(100);
  });

  test("readable usage totals are unchanged", () => {
    const summary = summarizeLlmResponses([
      response({ promptTokens: 100, cachedPromptTokens: 40, completionTokens: 10, reasoningTokens: 2 }, 250_000, 300),
    ]);
    expect(summary).toMatchObject({
      requests: 1,
      cacheHits: 1,
      cacheMisses: 0,
      promptTokens: 100,
      cachedPromptTokens: 40,
      completionTokens: 10,
      reasoningTokens: 2,
      costUsd: 0.25,
      latencyMsAvg: 300,
    });
  });
});
