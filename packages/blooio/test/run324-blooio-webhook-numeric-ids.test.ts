import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("blooio-webhook-numeric-ids", () => {
  test("blooio-webhook-numeric-ids", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ type: "message.received", data: { message_id: 12345, sender: 15551234567, chat_id: 999, text: "hi" } }), 1000); expect(ev).toMatchObject({ kind: "message", messageId: "12345", from: "15551234567", chatId: "999" });
    const ev2 = parseBlooioWebhook(JSON.stringify({ type: "message.received", data: { message_id: "m1", sender: "+15551234567", text: "hi" } }), 1000); expect(ev2).toMatchObject({ kind: "message", messageId: "m1" });
  });
});
