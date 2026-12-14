import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("blooio-webhook-group-chat-id", () => {
  test("blooio-webhook-group-chat-id", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.received", created_at: 1700000000000, data: { message_id: "m1", sender: "+12125550101", text: "hi all", group: { group_id: "grp_42" } } }), 1700000000000);
    expect(ev).toMatchObject({ kind: "message", isGroup: true, groupId: "grp_42", chatId: "grp_42" });
    const ev2 = parseBlooioWebhook(JSON.stringify({ id: "e2", type: "message.received", created_at: 1700000000000, data: { message_id: "m2", sender: "+12125550101", text: "hi" } }), 1700000000000);
    expect(ev2).toMatchObject({ chatId: "+12125550101", isGroup: false });
  });
});
