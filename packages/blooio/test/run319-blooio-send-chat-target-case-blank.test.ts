import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";

describe("blooio-send-chat-target-case-blank", () => {
  test("blooio-send-chat-target-case-blank", () => {
    const urls: string[] = []; const fetch = async (u: string) => { urls.push(u); return new Response(JSON.stringify({ data: { id: "m1", status: "queued" } }), { status: 201 }); };
    const client = new BlooioClient({ apiKey: "k", fetch: fetch as never });
    await client.send({ to: "CHAT: abc ", text: "hi", idempotencyKey: "k1" }); expect(urls[0]).toContain("/chats/abc/messages");
    await expect(client.send({ to: "chat:   ", text: "hi", idempotencyKey: "k2" })).rejects.toMatchObject({ failure: "invalid" });
  });
});
