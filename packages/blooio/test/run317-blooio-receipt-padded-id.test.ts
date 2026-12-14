import { describe, expect, test } from "vitest";
import { BlooioAdapter } from "../src/adapters/blooio-adapter.ts";

describe("blooio-receipt-padded-id", () => {
  test("blooio-receipt-padded-id", () => {
    const client = { getMessageStatus: async () => ({ data: { id: " msg_1 ", chat_id: " chat_1 ", status: "delivered" } }) } as never;
    const r = await new BlooioAdapter(client).receipt({ to: "+12125550101", text: "hi", idempotencyKey: "k1", providerMessageId: "msg_0" });
    expect(r.providerMessageId).toBe("msg_1");
    expect(r.chatId).toBe("chat_1");
  });
});
