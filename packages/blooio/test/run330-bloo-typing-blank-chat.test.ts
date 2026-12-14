import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";

describe("bloo-typing-blank-chat", () => {
  test("bloo-typing-blank-chat", async () => {
    let calls = 0; const c = new BlooioClient({ apiKey: "k", fetch: async () => { calls++; return new Response(null, { status: 200 }); } }); await c.startTyping(" "); await c.stopTyping(""); await c.markRead("  "); expect(calls).toBe(0);
    let okCalls = 0; const ok = new BlooioClient({ apiKey: "k", fetch: async () => { okCalls++; return new Response(null, { status: 200 }); } }); await ok.startTyping("chat1"); expect(okCalls).toBe(1);
  });
});
