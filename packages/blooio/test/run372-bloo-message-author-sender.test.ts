import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-message-author-sender", () => {
  test("bloo-message-author-sender", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.received", data: { message_id: "m1", author: "+12125550101", text: "hi" } }), 1760000000000);
    expect(ev.kind).toBe("message");
    if (ev.kind === "message") expect(ev.from).toBe("+12125550101");
    const viaFrom = parseBlooioWebhook(JSON.stringify({ id: "e2", type: "message.received", data: { message_id: "m2", from: "+12125550102", text: "hi" } }), 1760000000000);
    expect(viaFrom.kind).toBe("message");
    if (viaFrom.kind === "message") expect(viaFrom.from).toBe("+12125550102");
    const precedence = parseBlooioWebhook(JSON.stringify({ id: "e3", type: "message.received", data: { message_id: "m3", sender: "+12125550103", author: "+12125550104", from: "+12125550105", text: "hi" } }), 1760000000000);
    if (precedence.kind === "message") expect(precedence.from).toBe("+12125550103");
    const authorFirst = parseBlooioWebhook(JSON.stringify({ id: "e4", type: "message.received", data: { message_id: "m4", author: "+12125550104", from: "+12125550105", text: "hi" } }), 1760000000000);
    if (authorFirst.kind === "message") expect(authorFirst.from).toBe("+12125550104");
  });
});
