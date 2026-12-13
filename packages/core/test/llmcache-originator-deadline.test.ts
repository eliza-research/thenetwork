import { describe, expect, it } from "vitest";
import { withLLMCache } from "../src/llmCache.ts";
describe("llm cache originator deadline", () => {
  it("rejects at the deadline instead of hanging", async () => {
    const cached = withLLMCache({ chat: () => new Promise<string>(() => {}) }, { clock: { now: () => 0 } });
    await expect(cached.chat([{ role: "user", content: "hi" }], { deadlineMs: 5 })).rejects.toThrow(/deadline/);
  });
});
