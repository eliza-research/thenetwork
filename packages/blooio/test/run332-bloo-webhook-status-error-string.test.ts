import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-webhook-status-error-string", () => {
  test("bloo-webhook-status-error-string", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.failed", created_at: 1760000000000, data: { message_id: "m1", error: "rate_limited" } }), 1760000000000); expect(ev.kind).toBe("status"); expect(ev.kind === "status" && ev.errorCode).toBe("rate_limited");
    const ev2 = parseBlooioWebhook(JSON.stringify({ id: "e2", type: "message.failed", created_at: 1760000000000, data: { message_id: "m2", error: { code: "blocked", message: "no" } } }), 1760000000000); expect(ev2.kind === "status" && ev2.errorCode).toBe("blocked");
  });
});
