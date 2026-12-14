import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";

describe("bloo-send-padded-recipient", () => {
  test("bloo-send-padded-recipient", async () => {
    let sent: any; const client = new BlooioClient({ apiKey: "k", baseUrl: "https://api.example/v4", fetch: async (url: string, init: any) => { sent = { url, body: JSON.parse(init.body) }; return Response.json({ id: "m1", status: "sent" }); } });
    await client.send({ to: " +15551234567 ", text: "hi", idempotencyKey: "k1" }); expect(sent.body.to).toBe("+15551234567");
    await client.send({ to: " chat:abc ", text: "hi", idempotencyKey: "k2" }); expect(sent.url).toContain("/chats/abc/messages");
  });
});
