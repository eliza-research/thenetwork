import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-webhook-legacy-is-group-string", () => {
  test("bloo-webhook-legacy-is-group-string", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ event: "message.received", message_id: "m1", sender: "+12125550101", chat_id: "chat9", text: "hi all", is_group: "true", timestamp: 1760000000 }), 1760000000000);
    expect(ev.kind).toBe("message");
    if (ev.kind === "message") expect(ev.isGroup).toBe(true);
    const solo = parseBlooioWebhook(JSON.stringify({ event: "message.received", message_id: "m2", sender: "+12125550101", chat_id: "chat9", text: "hi", is_group: "false", timestamp: 1760000000 }), 1760000000000);
    if (solo.kind === "message") expect(solo.isGroup).toBe(false);
  });
});
