import { describe, expect, test } from "vitest";
import { dedupeKeysFor, parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-webhook-sender-from-alias", () => {
  test("bloo-webhook-sender-from-alias", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.received", data: { message_id: "m1", from: "+12125550101", text: "hi" } }), 1760000000000);
    expect(ev.kind).toBe("message");
    if (ev.kind === "message") expect(ev.from).toBe("+12125550101");
    const both = parseBlooioWebhook(JSON.stringify({ id: "e2", type: "message.received", data: { message_id: "m2", sender: "+12125550102", from: "+12125550101", text: "hi" } }), 1760000000000);
    if (both.kind === "message") expect(both.from).toBe("+12125550102");
    const rx = parseBlooioWebhook(JSON.stringify({ id: "e3", type: "message.reaction", data: { from: "+12125550101", chat_id: "chat_1", reaction: "love", target_message_id: "msg_9" } }), 1760000000000);
    expect(rx.kind).toBe("reaction");
    if (rx.kind === "reaction") expect(rx.from).toBe("+12125550101");
    expect(dedupeKeysFor(rx)).toContain("rx:chat_1:+12125550101:msg_9:love:1760000000000");
    const ty = parseBlooioWebhook(JSON.stringify({ id: "e4", type: "typing.started", data: { from: "+12125550101", chat_id: "chat_1" } }), 1760000000000);
    expect(ty.kind).toBe("typing");
    if (ty.kind === "typing") expect(ty.from).toBe("+12125550101");
    const legacy = parseBlooioWebhook(JSON.stringify({ event: "message.received", message_id: "m3", from: "+12125550101", text: "hi" }), 1760000000000);
    expect(legacy.kind).toBe("message");
    if (legacy.kind === "message") expect(legacy.from).toBe("+12125550101");
  });
});
