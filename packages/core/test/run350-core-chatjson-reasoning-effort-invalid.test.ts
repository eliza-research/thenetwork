import { describe, expect, test } from "vitest";
import { tryChatJson } from "../src/chatJson.ts";

describe("core-chatjson-reasoning-effort-invalid", () => {
  test("core-chatjson-reasoning-effort-invalid", async () => {
    { const seen: unknown[] = []; const llm = { chat: async (_m: unknown, opts: unknown) => { seen.push(opts); return "{\"ok\":true}"; } }; const r = await tryChatJson(llm as never, [{ role: "user", content: "hi" }] as never, (x) => x, { reasoningEffort: "extreme" as never }); expect(r.ok).toBe(true); expect(seen[0]).not.toHaveProperty("reasoningEffort"); }
    { const seen: unknown[] = []; const llm = { chat: async (_m: unknown, opts: unknown) => { seen.push(opts); return "{\"ok\":true}"; } }; await tryChatJson(llm as never, [{ role: "user", content: "hi" }] as never, (x) => x, { reasoningEffort: "low" }); expect(seen[0]).toMatchObject({ reasoningEffort: "low" }); }
  });
});
