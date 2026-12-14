import { describe, expect, test } from "vitest";
import { BlooioAdapter } from "../src/adapters/blooio-adapter.ts";
import { BlooioApiError } from "../src/blooio/client.ts";

describe("bloo-receipt-client-error-invalid", () => {
  test("bloo-receipt-client-error-invalid", async () => {
    const bad = new BlooioAdapter({ async getMessageStatus() { throw new BlooioApiError("bad request", 400); } } as never); const err = await bad.receipt({ to: "+12125550101", text: "hi", idempotencyKey: "k1", providerMessageId: "m1" }).catch(e => e); expect(err.failure).toBe("invalid");
    const busy = new BlooioAdapter({ async getMessageStatus() { throw new BlooioApiError("busy", 503); } } as never); const err2 = await busy.receipt({ to: "+12125550101", text: "hi", idempotencyKey: "k2", providerMessageId: "m2" }).catch(e => e); expect(err2.failure).toBe("retryable");
  });
});
