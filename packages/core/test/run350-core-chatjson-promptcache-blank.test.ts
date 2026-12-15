import { describe, expect, test } from "vitest";
import { tryChatJson } from "../src/chatJson.ts";

describe("core-chatjson-promptcache-blank", () => {
  test("core-chatjson-promptcache-blank", async () => {
    { const seen: unknown[] = []; const llm = { chat: async (_m: unknown, opts: unknown) => { seen.push(opts); return "{\"ok\":true}"; } }; const r = await tryChatJson(llm as never, [{ role: "user", content: "hi" }] as never, (x) => x, { promptCacheKey: "   " }); expect(r.ok).toBe(true); expect(seen[0]).not.toHaveProperty("promptCacheKey"); }
    { const seen: unknown[] = []; const llm = { chat: async (_m: unknown, opts: unknown) => { seen.push(opts); return "{\"ok\":true}"; } }; await tryChatJson(llm as never, [{ role: "user", content: "hi" }] as never, (x) => x, { promptCacheKey: " enrich-v1 " }); expect(seen[0]).toMatchObject({ promptCacheKey: "enrich-v1" }); }
  });
});
