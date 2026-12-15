import { describe, expect, test } from "vitest";
import { tryChatJson } from "../src/chatJson.ts";

describe("core-chatjson-fractional-attempts", () => {
  test("core-chatjson-fractional-attempts", async () => {
    { let calls = 0; const llm = { chat: async () => { calls++; return "not json"; } }; const r = await tryChatJson(llm as never, [{ role: "user", content: "x" }], (v) => v, { attempts: 2.5 }); expect(r.ok).toBe(false); if (!r.ok) expect(r.attempts).toBe(3); expect(calls).toBe(3); }
    { let calls = 0; const llm = { chat: async () => { calls++; return "not json"; } }; const r = await tryChatJson(llm as never, [{ role: "user", content: "x" }], (v) => v, { attempts: 2 }); expect(r.ok).toBe(false); if (!r.ok) expect(r.attempts).toBe(2); expect(calls).toBe(2); }
  });
});
