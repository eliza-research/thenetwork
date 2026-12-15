import { describe, expect, test } from "vitest";
import { BlooioAdapter } from "../src/adapters/blooio-adapter.ts";

describe("bloo-receipt-blank-chat-id", () => {
  test("bloo-receipt-blank-chat-id", async () => {
    const seen: string[] = [];
    const client = { send: async () => ({ providerMessageId: "m1", chatId: "c1", status: "queued" }), getMessageStatus: async (chatId: string, messageId: string) => { seen.push(chatId, messageId); return { status: "delivered" }; } };
    const adapter = new BlooioAdapter(client as never);
    await adapter.send({ to: "+12125550101", text: "hi", idempotencyKey: "k1" } as never);
    const receipt = await adapter.receipt({ to: "+12125550101", idempotencyKey: "k1", chatId: " ", providerMessageId: " " } as never);
    expect(seen).toEqual(["c1", "m1"]);
    expect(receipt.status).toBe("delivered");
    await adapter.receipt({ to: "chat:  ", idempotencyKey: "k1" } as never);
    await adapter.receipt({ to: "chat: c9 ", idempotencyKey: "k1" } as never);
    expect(seen).toEqual(["c1", "m1", "c1", "m1", "c9", "m1"]);
  });
});
