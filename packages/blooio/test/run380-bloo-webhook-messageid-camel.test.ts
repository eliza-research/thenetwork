import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-webhook-messageid-camel", () => {
  test("bloo-webhook-messageid-camel", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.received", data: { messageId: "m9", sender: "+12125550101", text: "hi" } }), 1760000000000);
    expect(ev.kind).toBe("message");
    if (ev.kind === "message") expect(ev.messageId).toBe("m9");
    const both = parseBlooioWebhook(JSON.stringify({ id: "e2", type: "message.received", data: { message_id: "m1", messageId: "m9", sender: "+12125550101", text: "hi" } }), 1760000000000);
    if (both.kind === "message") expect(both.messageId).toBe("m1");
  });
});
