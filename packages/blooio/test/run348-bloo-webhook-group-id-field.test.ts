import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-webhook-group-id-field", () => {
  test("bloo-webhook-group-id-field", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.received", created_at: 1700000000000, data: { message_id: "m1", sender: "+15551234567", chat_id: "grp_1", text: "hi", group: { id: "grp_1" } } }), 1700000000000);
    expect(ev.kind).toBe("message");
    expect(ev.kind === "message" ? ev.groupId : undefined).toBe("grp_1");
    expect(ev.kind === "message" ? ev.isGroup : false).toBe(true);
  });
  test("run349 follow-up", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e2", type: "message.received", created_at: 1700000000000, data: { message_id: "m2", sender: "+15551234567", chat_id: "grp_2", text: "hi", group_id: "grp_2" } }), 1700000000000);
    expect(ev.kind === "message" ? ev.groupId : undefined).toBe("grp_2");
    expect(ev.kind === "message" ? ev.isGroup : false).toBe(true);
  });
});
