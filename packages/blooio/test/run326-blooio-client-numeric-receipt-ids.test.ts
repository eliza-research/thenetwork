import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";

describe("blooio-client-numeric-receipt-ids", () => {
  test("blooio-client-numeric-receipt-ids", async () => {
    const client = new BlooioClient({ apiKey: "k", fetch: async () => new Response(JSON.stringify({ id: 12345, chat_id: 678, status: "queued" }), { status: 201, headers: { "content-type": "application/json" } }) }); const receipt = await client.send({ to: "+12125550101", text: "hi", idempotencyKey: "num-1" }); expect(receipt.providerMessageId).toBe("12345"); expect(receipt.chatId).toBe("678");
    const client2 = new BlooioClient({ apiKey: "k", fetch: async () => new Response(JSON.stringify({ id: "msg-1", chat_id: "chat-1", status: "queued" }), { status: 201, headers: { "content-type": "application/json" } }) }); const receipt2 = await client2.send({ to: "+12125550101", text: "hi", idempotencyKey: "num-2" }); expect(receipt2.providerMessageId).toBe("msg-1"); expect(receipt2.chatId).toBe("chat-1");
  });
});
