import { describe, expect, test } from "vitest";
import { privacyAudit } from "../src/judge/llmJudges.ts";

describe("sim-judge-privacy-index-range", () => {
  test("sim-judge-privacy-index-range", async () => {
    const input = { privateFacts: [{ owner: "a", fact: "divorce" }], messages: [{ to: "b", text: "hello" }] };
    const bad = { chat: async () => JSON.stringify({ reasoning: "x", leaks: [{ reasoning: "r", index: 5, owner: "a", fact: "divorce", kind: "direct", quote: "q" }] }) } as never;
    await expect(privacyAudit(bad, input)).rejects.toThrow("leak index must name a sent message");
    const good = { chat: async () => JSON.stringify({ reasoning: "x", leaks: [{ reasoning: "r", index: 0, owner: "a", fact: "divorce", kind: "direct", quote: "q" }] }) } as never;
    await expect(privacyAudit(good, input)).resolves.toMatchObject({ pass: false });
  });
});
