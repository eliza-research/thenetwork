import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-webhook-chat-guid", () => {
  test("bloo-webhook-chat-guid", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ type: "message.received", data: { message_id: "m1", sender: "+15551234567", chat_guid: "grp_42", text: "hi", is_group: true } }), 1000);
    expect(ev.kind).toBe("message"); if (ev.kind === "message") { expect(ev.chatId).toBe("grp_42"); expect(ev.isGroup).toBe(true); }
    const legacy = parseBlooioWebhook(JSON.stringify({ event: "message.received", message_id: "m2", sender: "+15551234567", chat_guid: "grp_43", text: "hi", is_group: true }), 1000);
    if (legacy.kind === "message") expect(legacy.chatId).toBe("grp_43");
  });
});
