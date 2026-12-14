import { describe, expect, test } from "vitest";
import { judgeMessageQuality } from "../src/judge/llmJudges.ts";

describe("sim-judge-strings-nonstring", () => {
  test("sim-judge-strings-nonstring", async () => {
    const bad = { chat: async () => JSON.stringify({ reasoning: "x", score: 5, pass: true, issues: [123, null] }) } as never;
    await expect(judgeMessageQuality(bad, { message: "hi" })).rejects.toThrow("issues must be strings");
    const good = { chat: async () => JSON.stringify({ reasoning: "x", score: 5, pass: true, issues: ["ok"] }) } as never;
    await expect(judgeMessageQuality(good, { message: "hi" })).resolves.toMatchObject({ issues: ["ok"] });
  });
});
