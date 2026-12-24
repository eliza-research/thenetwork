import { describe, expect, test } from "vitest";
import { BlooioAdapter } from "../src/adapters/blooio-adapter.ts";
import { BlooioClient } from "../src/blooio/client.ts";
import { normalizeAddress } from "../src/phone.ts";

describe("BlooioClient chat target case", () => {
  test("a CHAT: target routes to the chat, matching normalizeAddress", async () => {
    expect(normalizeAddress("CHAT:abc123")).toBe("chat:abc123");
    const urls: string[] = [];
    const client = new BlooioClient({
      apiKey: "test-key",
      fetch: async (input) => {
        urls.push(String(input));
        return new Response(JSON.stringify({ data: { id: "m1", status: "queued" } }), { status: 201 });
      },
    });
    const receipt = await client.send({ to: "CHAT:abc123", text: "hi", idempotencyKey: "k1" });
    expect(urls).toEqual(["https://api.blooio.com/v4/chats/abc123/messages"]);
    expect(receipt.chatId).toBe("abc123");
  });

  test("adapter receipt lookup derives the chat id from a CHAT: target", async () => {
    const lookups: string[] = [];
    const fake = {
      send: async () => ({ providerMessageId: "m1", status: "queued" }),
      getMessageStatus: async (chatId: string) => {
        lookups.push(chatId);
        return { data: { id: "m1", status: "delivered" } };
      },
    };
    const adapter = new BlooioAdapter(fake as unknown as BlooioClient);
    const req = { to: "CHAT:abc123", text: "hi", idempotencyKey: "k2" };
    await adapter.send(req);
    const receipt = await adapter.receipt(req);
    expect(lookups).toEqual(["abc123"]);
    expect(receipt.chatId).toBe("abc123");
  });
});
