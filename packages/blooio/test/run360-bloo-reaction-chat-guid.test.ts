import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-reaction-chat-guid", () => {
  test("bloo-reaction-chat-guid", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.reaction", data: { sender: "+12125550101", chat_guid: "guid8", reaction: "heart", target_message_id: "m1" } }), 1760000000000);
    expect(ev.kind).toBe("reaction");
    if (ev.kind === "reaction") expect(ev.chatId).toBe("guid8");
  });
});
