import { describe, expect, test } from "vitest";
import { BlooioAdapter } from "../src/adapters/blooio-adapter.ts";

describe("blooio-adapter-receipt-blank-ids", () => {
  test("blooio-adapter-receipt-blank-ids", () => {
    const client = { send: async () => ({ providerMessageId: "m1", chatId: "c1", status: "sent" }), getMessageStatus: async (chatId: string, messageId: string) => ({ id: messageId, chat_id: chatId, status: "delivered" }) };
    const adapter = new BlooioAdapter(client as never);
    await adapter.send({ to: "+12125550101", text: "hi", idempotencyKey: "k1" });
    await expect(adapter.receipt({ to: "+12125550101", text: "hi", idempotencyKey: "k1", providerMessageId: " ", chatId: "" })).resolves.toMatchObject({ providerMessageId: "m1", chatId: "c1", status: "delivered" });
  });
});
