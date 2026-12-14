import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-webhook-group-id-fallback", () => {
  test("bloo-webhook-group-id-fallback", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.received", created_at: 1000, data: { message_id: "m1", sender: "+12125550101", chat_id: "grp_9", group: { id: "grp_9" }, text: "hi" } }), 2000);
    expect(ev.kind).toBe("message"); if (ev.kind === "message") { expect(ev.isGroup).toBe(true); expect(ev.groupId).toBe("grp_9"); }
    const ev2 = parseBlooioWebhook(JSON.stringify({ id: "e2", type: "message.received", created_at: 1000, data: { message_id: "m2", sender: "+12125550101", chat_id: "grp_9", group: { group_id: "grp_9", id: "other" }, text: "hi" } }), 2000); if (ev2.kind === "message") expect(ev2.groupId).toBe("grp_9");
  });
});
