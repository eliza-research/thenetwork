import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("blooio-webhook-numeric-string-timestamp", () => {
  test("blooio-webhook-numeric-string-timestamp", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.received", created_at: "1700000000", data: { message_id: "m1", sender: "+12125550101", text: "hi" } }), 42); expect(ev.kind).toBe("message"); if (ev.kind === "message") expect(ev.receivedAt).toBe(1700000000000);
    const ev2 = parseBlooioWebhook(JSON.stringify({ id: "e2", type: "message.received", created_at: 1700000000, data: { message_id: "m2", sender: "+12125550101", text: "hi" } }), 42); if (ev2.kind === "message") expect(ev2.receivedAt).toBe(1700000000000);
  });
});
