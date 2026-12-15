import { describe, expect, test } from "vitest";
import { BlooioAdapter } from "../src/adapters/blooio-adapter.ts";

describe("bloo-receipt-unknown-protocol-transport", () => {
  test("bloo-receipt-unknown-protocol-transport", async () => {
    const client = { getMessageStatus: async () => ({ data: { id: "m1", chat_id: "c1", status: "delivered", protocol: "carrier-pigeon", transport: "sms" } }) };
    const adapter = new BlooioAdapter(client as never);
    const receipt = await adapter.receipt({ to: "+15551234567", text: "hi", idempotencyKey: "k1", chatId: "c1", providerMessageId: "m1" } as never);
    expect(receipt.transport).toBe("sms");
    expect(receipt.status).toBe("delivered");
  });
});
