import { describe, expect, test } from "vitest";
import { BlooioAdapter } from "../src/adapters/blooio-adapter.ts";

describe("bloo-receipt-chatid-camel", () => {
  test("bloo-receipt-chatid-camel", async () => {
    const adapter = new BlooioAdapter({ getMessageStatus: async () => ({ message_id: "m9", chatId: "chat9", status: "delivered" }) } as never);
    const receipt = await adapter.receipt({ idempotencyKey: "k1", to: "+12125550101", providerMessageId: "m1", chatId: "c1" } as never);
    expect(receipt.chatId).toBe("chat9");
    expect(receipt.status).toBe("delivered");
  });
});
