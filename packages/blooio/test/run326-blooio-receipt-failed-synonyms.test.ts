import { describe, expect, test } from "vitest";
import { BlooioAdapter } from "../src/adapters/blooio-adapter.ts";

describe("blooio-receipt-failed-synonyms", () => {
  test("blooio-receipt-failed-synonyms", async () => {
    const adapter = new BlooioAdapter({ getMessageStatus: async () => ({ status: "undelivered" }) } as never); const receipt = await adapter.receipt({ to: "+12125550101", text: "hi", idempotencyKey: "r1", providerMessageId: "m1" } as never); expect(receipt.status).toBe("failed");
    const adapter2 = new BlooioAdapter({ getMessageStatus: async () => ({ status: "delivered" }) } as never); const receipt2 = await adapter2.receipt({ to: "+12125550101", text: "hi", idempotencyKey: "r2", providerMessageId: "m2" } as never); expect(receipt2.status).toBe("delivered");
  });
});
