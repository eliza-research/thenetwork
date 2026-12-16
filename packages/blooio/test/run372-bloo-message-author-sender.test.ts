import { describe, expect, test } from "vitest";
import { parseBlooioWebhook, verifyBlooioSignature, signBlooioPayload } from "../src/blooio/webhook.ts";

describe("bloo-message-author-sender", () => {
  test("bloo-message-author-sender", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.received", data: { message_id: "m1", author: "+12125550101", text: "hi" } }), 1760000000000);
    expect(ev.kind).toBe("message");
    if (ev.kind === "message") expect(ev.from).toBe("+12125550101");
  });
});
