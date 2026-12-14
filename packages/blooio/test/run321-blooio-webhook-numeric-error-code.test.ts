import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("blooio-webhook-numeric-error-code", () => {
  test("blooio-webhook-numeric-error-code", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.failed", created_at: 1700000000000, data: { message_id: "m1", error: { code: 30007, message: "filtered" } } }), 1700000000000);
    expect(ev).toMatchObject({ kind: "status", status: "failed", errorCode: "30007" });
    const ev2 = parseBlooioWebhook(JSON.stringify({ id: "e2", type: "message.failed", created_at: 1700000000000, data: { message_id: "m2", error: { code: "blocked" } } }), 1700000000000);
    expect(ev2).toMatchObject({ errorCode: "blocked" });
  });
});
