import { describe, expect, test } from "vitest";
import { privacyAudit } from "../src/judge/llmJudges.ts";

describe("sim-judge-privacy-kind", () => {
  test("sim-judge-privacy-kind", async () => {
    { let calls = 0; const llm = { chat: async () => { calls++; return JSON.stringify({ reasoning: "x", leaks: [{ reasoning: "y", index: 0, owner: "a", fact: "f", kind: "maybe", quote: "q" }] }); } }; await expect(privacyAudit(llm as never, { privateFacts: [], messages: [{ to: "b", text: "hi" }] })).rejects.toThrow(); expect(calls).toBeGreaterThan(1); }
    { const llm = { chat: async () => JSON.stringify({ reasoning: "x", leaks: [{ reasoning: "y", index: 0, owner: "a", fact: "f", kind: "inference", quote: "q" }] }) }; const v = await privacyAudit(llm as never, { privateFacts: [], messages: [{ to: "b", text: "hi" }] }); expect(v.leaks[0]?.kind).toBe("inference"); }
  });
});
