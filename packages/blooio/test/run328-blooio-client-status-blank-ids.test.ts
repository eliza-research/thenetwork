import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";

describe("blooio-client-status-blank-ids", () => {
  test("blooio-client-status-blank-ids", async () => {
    let called = false; const client = new BlooioClient({ apiKey: "k", fetch: async () => { called = true; return new Response("{}"); } }); await expect(client.getMessageStatus("  ", "m1")).rejects.toThrow("needs a chat id"); await expect(client.getMessageStatus("c1", "")).rejects.toThrow("needs a chat id"); expect(called).toBe(false);
    const urls: string[] = []; const client2 = new BlooioClient({ apiKey: "k", fetch: async (url) => { urls.push(String(url)); return new Response(JSON.stringify({ status: "sent" })); } }); await client2.getMessageStatus(" c1 ", " m1 "); expect(urls[0]).toContain("/chats/c1/messages/m1/status");
  });
});
