import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-webhook-reply-to-id", () => {
  test("bloo-webhook-reply-to-id", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.received", data: { message_id: "m2", sender: "+12125550101", text: "yes that one", in_reply_to_id: "m1" } }), 1760000000000);
    expect(ev.kind).toBe("message");
    if (ev.kind === "message") expect(ev.replyToMessageId).toBe("m1");
  });
});
