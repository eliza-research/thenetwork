import { describe, expect, test } from "vitest";
import { tryChatJson } from "../src/chatJson.ts";

describe("core-chatjson-grow-invalid", () => {
  test("core-chatjson-grow-invalid", async () => {
    const budgets: unknown[] = []; let calls = 0; const llm = { chat: async (_messages: unknown, opts: { maxTokens?: number }) => { budgets.push(opts.maxTokens); calls += 1; return calls === 1 ? "not json" : "{\"ok\":true}"; } } as never; const result = await tryChatJson(llm, [{ role: "user", content: "hi" }] as never, (raw: unknown) => raw, { attempts: 2, maxTokens: 100, grow: () => Number.NaN }); expect(result.ok).toBe(true); expect(budgets).toEqual([100, 100]);
    const budgets2: unknown[] = []; let calls2 = 0; const llm2 = { chat: async (_messages: unknown, opts: { maxTokens?: number }) => { budgets2.push(opts.maxTokens); calls2 += 1; return calls2 === 1 ? "not json" : "{\"ok\":true}"; } } as never; await tryChatJson(llm2, [{ role: "user", content: "hi" }] as never, (raw: unknown) => raw, { attempts: 2, maxTokens: 100, grow: (n: number) => n * 2 }); expect(budgets2).toEqual([100, 200]);
  });
});
