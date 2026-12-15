import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-reply-to-camel", () => {
  test("bloo-reply-to-camel", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.received", data: { message_id: "m2", sender: "+12125550101", text: "yes", replyToMessageId: "m1" } }), 1760000000000);
    expect(ev.kind).toBe("message");
    if (ev.kind === "message") expect(ev.replyToMessageId).toBe("m1");
  });
});
