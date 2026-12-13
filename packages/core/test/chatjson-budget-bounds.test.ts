import { describe, expect, test } from "vitest";
import { tryChatJson } from "../src/chatJson.ts";
describe("chatJson budget bounds", () => {
  test("invalid budgets and temperature never reach the client", async () => {
    const seen: Array<Record<string, unknown>> = [];
    let calls = 0;
    const llm = { chat: async (_messages: unknown, opts: Record<string, unknown>) => {
      seen.push(opts);
      calls += 1;
      return calls === 1 ? "not json" : '{"ok":true}';
    } } as never;
    const result = await tryChatJson(llm, [{ role: "user", content: "hi" }] as never,
      (raw) => raw as { ok: boolean },
      { attempts: 2, maxTokens: 100, temperature: Number.NaN, grow: () => -10 });
    expect(result.ok).toBe(true);
    expect(seen).toHaveLength(2);
    expect(seen[0]).not.toHaveProperty("temperature");
    expect(seen[1]?.maxTokens).toBe(100);
  });
});
