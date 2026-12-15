import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-webhook-is-group-string", () => {
  test("bloo-webhook-is-group-string", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.received", created_at: 1760000000000, data: { message_id: "m1", sender: "+12125550101", chat_id: "chat9", text: "hi all", is_group: "true" } }), 1760000000000);
    expect(ev.kind).toBe("message");
    if (ev.kind === "message") expect(ev.isGroup).toBe(true);
    const solo = parseBlooioWebhook(JSON.stringify({ id: "e2", type: "message.received", created_at: 1760000000000, data: { message_id: "m2", sender: "+12125550101", chat_id: "chat9", text: "hi", is_group: "false" } }), 1760000000000);
    if (solo.kind === "message") expect(solo.isGroup).toBe(false);
  });
});
