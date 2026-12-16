import { describe, expect, test } from "vitest";
import { BlooioAdapter } from "../src/adapters/blooio-adapter.ts";

describe("bloo-adapter-receipt-messageid-camel", () => {
  test("bloo-adapter-receipt-messageid-camel", async () => {
    const adapter = new BlooioAdapter({ getMessageStatus: async () => ({ messageId: "m9", status: "delivered" }) } as never);
    const receipt = await adapter.receipt({ idempotencyKey: "k1", to: "+12125550101", providerMessageId: "m1", chatId: "c1" } as never);
    expect(receipt.providerMessageId).toBe("m9");
    expect(receipt.status).toBe("delivered");
  });
});
