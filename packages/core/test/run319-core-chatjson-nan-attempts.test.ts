import { describe, expect, test } from "vitest";
import { tryChatJson } from "../src/chatJson.ts";

describe("core-chatjson-nan-attempts", () => {
  test("core-chatjson-nan-attempts", () => {
    let calls = 0; const llm = { chat: async () => { calls++; return "{}"; } } as never;
    const r = await tryChatJson(llm, [], (x) => x, { attempts: NaN });
    expect(r.ok).toBe(true); expect(calls).toBe(1);
  });
});
