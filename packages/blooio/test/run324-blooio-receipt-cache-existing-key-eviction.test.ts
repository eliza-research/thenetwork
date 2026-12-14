import { describe, expect, test } from "vitest";
import { BlooioAdapter } from "../src/adapters/blooio-adapter.ts";

describe("blooio-receipt-cache-existing-key-eviction", () => {
  test("blooio-receipt-cache-existing-key-eviction", async () => {
    let n = 0; const client = { send: async () => ({ providerMessageId: `m${++n}`, chatId: "c", status: "sent" }), getMessageStatus: async (_chat: string, id: string) => ({ id, status: "delivered" }) }; const adapter = new BlooioAdapter(client as never); for (let i = 0; i < 1024; i++) await adapter.send({ to: "+15551234567", text: "hi", idempotencyKey: `k${i}` } as never); await adapter.send({ to: "+15551234567", text: "hi", idempotencyKey: "k1023" } as never); await expect(adapter.receipt({ to: "+15551234567", idempotencyKey: "k0" } as never)).resolves.toMatchObject({ providerMessageId: "m1" });
    await expect(adapter.receipt({ to: "+15551234567", idempotencyKey: "k1023" } as never)).resolves.toMatchObject({ status: "delivered" });
  });
});
