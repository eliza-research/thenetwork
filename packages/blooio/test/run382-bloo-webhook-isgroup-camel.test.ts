import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-webhook-isgroup-camel", () => {
  test("bloo-webhook-isgroup-camel", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.received", data: { message_id: "m1", sender: "+12125550101", chat_id: "chat9", isGroup: true, text: "hi all" } }), 1760000000000);
    expect(ev.kind).toBe("message");
    if (ev.kind === "message") expect(ev.isGroup).toBe(true);
    const solo = parseBlooioWebhook(JSON.stringify({ id: "e2", type: "message.received", data: { message_id: "m2", sender: "+12125550101", chat_id: "chat9", text: "hi" } }), 1760000000000);
    if (solo.kind === "message") expect(solo.isGroup).toBe(false);
  });
});
