import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-status-chat-guid", () => {
  test("bloo-status-chat-guid", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.delivered", data: { message_id: "m1", chat_guid: "guid9" } }), 1760000000000);
    expect(ev.kind).toBe("status");
    if (ev.kind === "status") expect(ev.chatId).toBe("guid9");
  });
});
