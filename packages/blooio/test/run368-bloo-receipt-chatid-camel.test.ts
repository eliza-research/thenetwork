import { describe, expect, test } from "vitest";
import { BlooioAdapter } from "../src/adapters/blooio-adapter.ts";

describe("bloo-receipt-chatid-camel", () => {
  test("bloo-receipt-chatid-camel", async () => {
    const adapter = new BlooioAdapter({ getMessageStatus: async () => ({ message_id: "m9", chatId: "chat9", status: "delivered" }) } as never);
    const receipt = await adapter.receipt({ idempotencyKey: "k1", to: "+12125550101", providerMessageId: "m1", chatId: "c1" } as never);
    expect(receipt.chatId).toBe("chat9");
    expect(receipt.status).toBe("delivered");
    const blankSnake = new BlooioAdapter({ getMessageStatus: async () => ({ message_id: "m9", chat_id: " ", chatId: "chat9", status: "delivered" }) } as never);
    expect((await blankSnake.receipt({ idempotencyKey: "k2", to: "+12125550101", providerMessageId: "m2", chatId: "c1" } as never)).chatId).toBe("chat9");
    const blankCamel = new BlooioAdapter({ getMessageStatus: async () => ({ message_id: "m9", chatId: "  ", status: "delivered" }) } as never);
    expect((await blankCamel.receipt({ idempotencyKey: "k3", to: "+12125550101", providerMessageId: "m3", chatId: "c1" } as never)).chatId).toBe("c1");
  });
});
