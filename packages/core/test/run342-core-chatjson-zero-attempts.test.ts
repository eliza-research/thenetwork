import { describe, expect, test } from "vitest";
import { tryChatJson } from "../src/chatJson.ts";

describe("core-chatjson-zero-attempts", () => {
  test("core-chatjson-zero-attempts", async () => {
    { const llm = { chat: async () => "{}" } as never; const r = await tryChatJson(llm, [], (x) => x, { attempts: 0 }); expect(r.ok).toBe(false); if (!r.ok) { expect(r.error).toBeInstanceOf(Error); expect(r.attempts).toBe(0); } }
    { const llm = { chat: async () => "{}" } as never; const r = await tryChatJson(llm, [], (x) => x, { attempts: 1 }); expect(r.ok).toBe(true); }
  });
});
