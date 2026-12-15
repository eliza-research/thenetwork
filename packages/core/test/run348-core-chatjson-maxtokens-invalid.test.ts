import { describe, expect, test } from "vitest";
import { tryChatJson } from "../src/chatJson.ts";

describe("core-chatjson-maxtokens-invalid", () => {
  test("core-chatjson-maxtokens-invalid", async () => {
    { let seen: unknown = "unset"; const llm = { chat: async (_messages: unknown, opts: { maxTokens?: number }) => { seen = opts.maxTokens; return "{}"; } }; const r = await tryChatJson(llm as never, [{ role: "user", content: "x" }], (v) => v, { maxTokens: Number.NaN }); expect(r.ok).toBe(true); expect(seen).toBeUndefined(); }
    { let seen: unknown = "unset"; const llm = { chat: async (_messages: unknown, opts: { maxTokens?: number }) => { seen = opts.maxTokens; return "{}"; } }; const r = await tryChatJson(llm as never, [{ role: "user", content: "x" }], (v) => v, { maxTokens: 500 }); expect(r.ok).toBe(true); expect(seen).toBe(500); }
  });
  test("run349 follow-up", async () => {
    for (const bad of [0, -5, Number.POSITIVE_INFINITY, 0.5]) {
      let seen: unknown = "unset";
      const llm = { chat: async (_messages: unknown, opts: { maxTokens?: number }) => { seen = opts.maxTokens; return "{}"; } };
      const r = await tryChatJson(llm as never, [{ role: "user", content: "x" }], (v) => v, { maxTokens: bad });
      expect(r.ok).toBe(true);
      expect(seen).toBeUndefined();
    }
    let seen: unknown = "unset";
    const llm = { chat: async (_messages: unknown, opts: { maxTokens?: number }) => { seen = opts.maxTokens; return "{}"; } };
    await tryChatJson(llm as never, [{ role: "user", content: "x" }], (v) => v, { maxTokens: 1.9 });
    expect(seen).toBe(1);
  });
});
