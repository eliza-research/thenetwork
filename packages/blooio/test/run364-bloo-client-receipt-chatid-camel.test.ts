import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, BlooioClient } from "../src/blooio/client.ts";

describe("bloo-client-receipt-chatid-camel", () => {
  test("bloo-client-receipt-chatid-camel", async () => {
    const client = new BlooioClient({ apiKey: "k", fetch: async () => new Response(JSON.stringify({ data: { id: "m1", chatId: "chat9", status: "sent" } }), { status: 201, headers: { "content-type": "application/json" } }) });
    const receipt = await client.send({ to: "+12125550101", text: "hi", idempotencyKey: "k1" } as never);
    expect(receipt.chatId).toBe("chat9");
  });
});
