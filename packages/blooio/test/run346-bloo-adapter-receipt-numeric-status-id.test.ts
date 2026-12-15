import { describe, expect, test } from "vitest";
import { BlooioAdapter } from "../src/adapters/blooio-adapter.ts";

describe("bloo-adapter-receipt-numeric-status-id", () => {
  test("bloo-adapter-receipt-numeric-status-id", async () => {
    const client = { getMessageStatus: async () => ({ data: { id: "m1", chat_id: 12345, status: "delivered" } }) };
    const adapter = new BlooioAdapter(client as never);
    await expect(adapter.receipt({ to: "+15551234567", text: "hi", idempotencyKey: "k1", providerMessageId: "m1" })).resolves.toMatchObject({ chatId: "12345", status: "delivered" });
  });
});
