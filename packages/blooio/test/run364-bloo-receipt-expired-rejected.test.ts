import { describe, expect, test } from "vitest";
import { BlooioAdapter } from "../src/adapters/blooio-adapter.ts";

describe("bloo-receipt-expired-rejected", () => {
  test("bloo-receipt-expired-rejected", async () => {
    const adapter = new BlooioAdapter({ getMessageStatus: async () => ({ status: "expired" }) } as never);
    const receipt = await adapter.receipt({ idempotencyKey: "k1", to: "+12125550101", providerMessageId: "m1", chatId: "c1" } as never);
    expect(receipt.status).toBe("failed");
    const adapter2 = new BlooioAdapter({ getMessageStatus: async () => ({ status: "rejected" }) } as never);
    const receipt2 = await adapter2.receipt({ idempotencyKey: "k2", to: "+12125550101", providerMessageId: "m2", chatId: "c1" } as never);
    expect(receipt2.status).toBe("failed");
  });
});
