import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-webhook-from-number-sender", () => {
  test("bloo-webhook-from-number-sender", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.received", data: { message_id: "m1", from_number: "+12125550101", text: "hi" } }), 1760000000000);
    expect(ev.kind).toBe("message");
    if (ev.kind === "message") expect(ev.from).toBe("+12125550101");
    const fromArm = parseBlooioWebhook(JSON.stringify({ id: "e2", type: "message.received", data: { message_id: "m2", from: "+12125550102", text: "hi" } }), 1760000000000);
    expect(fromArm.kind).toBe("message");
    if (fromArm.kind === "message") expect(fromArm.from).toBe("+12125550102");
    const precedence = parseBlooioWebhook(JSON.stringify({ id: "e3", type: "message.received", data: { message_id: "m3", sender: "+12125550103", from_number: "+12125550104", text: "hi" } }), 1760000000000);
    expect(precedence.kind).toBe("message");
    if (precedence.kind === "message") expect(precedence.from).toBe("+12125550103");
  });
});
