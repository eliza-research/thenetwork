import { describe, expect, test } from "vitest";
import { LLMPersonaAgent } from "../src/agent/llmAgent.ts";

describe("sim-llmagent-usage-nonfinite", () => {
  test("sim-llmagent-usage-nonfinite", () => {
    { const agent = new LLMPersonaAgent({ chat: async () => "{}" } as never, 0); agent.recordResponse({ usage: { promptTokens: Number.NaN, completionTokens: -5, reasoningTokens: Infinity }, costMicro: Number.NaN, latencyMs: -1 } as never); const s = agent.usageSummary(); expect(s.promptTokens).toBe(0); expect(s.completionTokens).toBe(0); expect(s.costMicro).toBe(0); expect(s.meanLatencyMs).toBe(0); }
    { const agent = new LLMPersonaAgent({ chat: async () => "{}" } as never, 0); agent.recordResponse({ usage: { promptTokens: 10, completionTokens: 5, reasoningTokens: 2 }, costMicro: 7, latencyMs: 100 } as never); const s = agent.usageSummary(); expect(s.promptTokens).toBe(10); expect(s.meanLatencyMs).toBe(100); }
  });
});
