import { describe, expect, test } from "vitest";
import { BlooioAdapter } from "../src/adapters/blooio-adapter.ts";

describe("blooio-receipt-data-array-envelope", () => {
  test("blooio-receipt-data-array-envelope", async () => {
    const adapter = new BlooioAdapter({ getMessageStatus: async () => ({ data: [], status: "delivered", id: "m1", chat_id: "c1" }) } as never); await expect(adapter.receipt({ to: "+12125550101", text: "hi", idempotencyKey: "k", chatId: "c1", providerMessageId: "m1" })).resolves.toMatchObject({ status: "delivered" });
    const adapter2 = new BlooioAdapter({ getMessageStatus: async () => ({ data: { status: "read", id: "m1", chat_id: "c1" } }) } as never); await expect(adapter2.receipt({ to: "+12125550101", text: "hi", idempotencyKey: "k", chatId: "c1", providerMessageId: "m1" })).resolves.toMatchObject({ status: "read" });
  });
});
