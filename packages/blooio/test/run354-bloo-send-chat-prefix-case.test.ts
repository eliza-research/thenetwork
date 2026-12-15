import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";

describe("bloo-send-chat-prefix-case", () => {
  test("bloo-send-chat-prefix-case", async () => {
    let url = "";
    const client = new BlooioClient({ apiKey: "k", fetch: (async (u: string) => { url = u; return new Response(JSON.stringify({ id: "m1", status: "sent" })); }) as never });
    await client.send({ to: "Chat:chat9", text: "hi all", idempotencyKey: "k1" });
    expect(url.endsWith("/chats/chat9/messages")).toBe(true);
  });
});
