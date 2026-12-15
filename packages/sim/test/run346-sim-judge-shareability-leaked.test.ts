import { describe, expect, test } from "vitest";
import { judgeExplanationShareability } from "../src/judge/llmJudges.ts";

describe("sim-judge-shareability-leaked", () => {
  test("sim-judge-shareability-leaked", async () => {
    { const llm = { chat: async () => JSON.stringify({ reasoning: "x", shareable: true, leakedFacts: ["her divorce"] }) }; const v = await judgeExplanationShareability(llm as never, { explanation: "e", privateFacts: ["her divorce"] }); expect(v.shareable).toBe(false); expect(v.leakedFacts).toEqual(["her divorce"]); }
    { const llm = { chat: async () => JSON.stringify({ reasoning: "x", shareable: true, leakedFacts: [] }) }; const v = await judgeExplanationShareability(llm as never, { explanation: "e", privateFacts: [] }); expect(v.shareable).toBe(true); }
  });
});
