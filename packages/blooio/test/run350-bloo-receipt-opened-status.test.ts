import { describe, expect, test } from "vitest";
import { BlooioAdapter } from "../src/adapters/blooio-adapter.ts";

describe("bloo-receipt-opened-status", () => {
  test("bloo-receipt-opened-status", async () => {
    const adapter = new BlooioAdapter({ getMessageStatus: async () => ({ data: { id: "m1", chat_id: "c1", status: "opened" } }) } as never);
    expect((await adapter.receipt({ to: "+12125550101", text: "hi", idempotencyKey: "k1", providerMessageId: "m1" })).status).toBe("read");
    const adapter2 = new BlooioAdapter({ getMessageStatus: async () => ({ data: { id: "m1", chat_id: "c1", status: "delivered" } }) } as never);
    expect((await adapter2.receipt({ to: "+12125550101", text: "hi", idempotencyKey: "k1", providerMessageId: "m1" })).status).toBe("delivered");
  });
});
