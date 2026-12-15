import { describe, expect, test } from "vitest";
import { BlooioAdapter } from "../src/adapters/blooio-adapter.ts";

describe("bloo-adapter-chat-target-case", () => {
  test("bloo-adapter-chat-target-case", async () => {
    const seen: string[] = []; const client = { send: async (sent: { to: string }) => { seen.push(sent.to); return { providerMessageId: "m1", status: "sent" }; }, getMessageStatus: async (chatId: string) => { seen.push(chatId); return { id: "m1", status: "delivered" }; } };
    const adapter = new BlooioAdapter(client as never); await adapter.send({ to: " CHAT:abc ", text: "hi", idempotencyKey: "k1" });
    await adapter.receipt({ to: " CHAT:abc ", text: "hi", idempotencyKey: "k1" }); expect(seen).toEqual(["chat:abc", "abc"]);
  });
});
