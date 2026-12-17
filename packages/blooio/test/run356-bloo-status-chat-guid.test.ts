import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-status-chat-guid", () => {
  test("bloo-status-chat-guid", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.delivered", data: { message_id: "m1", chat_guid: "guid9" } }), 1760000000000);
    expect(ev.kind).toBe("status");
    if (ev.kind === "status") expect(ev.chatId).toBe("guid9");
    const precedence = parseBlooioWebhook(JSON.stringify({ id: "e2", type: "message.delivered", data: { message_id: "m2", chat_id: "chat9", chat_guid: "guid9" } }), 1760000000000);
    expect(precedence.kind).toBe("status");
    if (precedence.kind === "status") expect(precedence.chatId).toBe("chat9");
    const message = parseBlooioWebhook(JSON.stringify({ id: "e3", type: "message.received", data: { message_id: "m3", sender: "+12125550101", chat_guid: "guid9", text: "hi" } }), 1760000000000);
    expect(message.kind).toBe("message");
    if (message.kind === "message") expect(message.chatId).toBe("guid9");
    const typing = parseBlooioWebhook(JSON.stringify({ id: "e4", type: "typing.started", data: { sender: "+12125550101", chat_guid: "guid9" } }), 1760000000000);
    expect(typing.kind).toBe("typing");
    if (typing.kind === "typing") expect(typing.chatId).toBe("guid9");
    const legacy = parseBlooioWebhook(JSON.stringify({ event: "message.received", message_id: "m5", sender: "+12125550101", chat_guid: "guid9", text: "hi", timestamp: 1760000000 }), 1760000000000);
    expect(legacy.kind).toBe("message");
    if (legacy.kind === "message") expect(legacy.chatId).toBe("guid9");
  });
});
