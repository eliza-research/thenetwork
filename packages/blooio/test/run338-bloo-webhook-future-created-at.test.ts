import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-webhook-future-created-at", () => {
  test("bloo-webhook-future-created-at", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ type: "message.received", created_at: 9999999999999, data: { message_id: "m1", sender: "+15551234567", text: "hi" } }), 1000000);
    expect(ev.kind).toBe("message"); if (ev.kind === "message") expect(ev.receivedAt).toBe(1000000);
    const past = parseBlooioWebhook(JSON.stringify({ type: "message.received", created_at: 500000, data: { message_id: "m2", sender: "+15551234567", text: "hi" } }), 1000000);
    if (past.kind === "message") expect(past.receivedAt).toBe(500000);
  });
});
