import { describe, expect, test } from "vitest";
import { BlooioAdapter } from "../src/adapters/blooio-adapter.ts";

describe("bloo-receipt-error-failure-status", () => {
  test("bloo-receipt-error-failure-status", async () => {
    const adapter = new BlooioAdapter({ getMessageStatus: async () => ({ message_id: "m9", status: "error" }) } as never);
    const receipt = await adapter.receipt({ idempotencyKey: "k1", to: "+12125550101", providerMessageId: "m1", chatId: "c1" } as never);
    expect(receipt.status).toBe("failed");
  });
});
