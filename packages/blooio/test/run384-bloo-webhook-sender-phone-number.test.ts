import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-webhook-sender-phone-number", () => {
  test("bloo-webhook-sender-phone-number", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.received", data: { message_id: "m1", phone_number: "+12125550101", text: "hi" } }), 1760000000000);
    expect(ev.kind).toBe("message");
    if (ev.kind === "message") expect(ev.from).toBe("+12125550101");
    const own = parseBlooioWebhook(JSON.stringify({ id: "e2", type: "message.received", data: { message_id: "m2", phone_number: "+12125550101", to: "+12125550101", text: "hi" } }), 1760000000000);
    expect(own.kind).toBe("ignored");
    const named = parseBlooioWebhook(JSON.stringify({ id: "e3", type: "message.received", data: { message_id: "m3", sender: "+12125550102", phone_number: "+12125550101", text: "hi" } }), 1760000000000);
    if (named.kind === "message") expect(named.from).toBe("+12125550102");
  });
});
