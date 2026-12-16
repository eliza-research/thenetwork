import { describe, expect, test } from "vitest";
import { parseBlooioWebhook, verifyBlooioSignature, signBlooioPayload } from "../src/blooio/webhook.ts";

describe("bloo-message-replyto-camel", () => {
  test("bloo-message-replyto-camel", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.received", data: { message_id: "m1", sender: "+12125550101", text: "hi", replyToMessageId: "m0" } }), 1760000000000);
    expect(ev.kind).toBe("message");
    if (ev.kind === "message") expect(ev.replyToMessageId).toBe("m0");
  });
});
