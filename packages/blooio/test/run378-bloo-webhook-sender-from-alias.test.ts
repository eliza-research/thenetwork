import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-webhook-sender-from-alias", () => {
  test("bloo-webhook-sender-from-alias", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.received", data: { message_id: "m1", from: "+12125550101", text: "hi" } }), 1760000000000);
    expect(ev.kind).toBe("message");
    if (ev.kind === "message") expect(ev.from).toBe("+12125550101");
    const both = parseBlooioWebhook(JSON.stringify({ id: "e2", type: "message.received", data: { message_id: "m2", sender: "+12125550102", from: "+12125550101", text: "hi" } }), 1760000000000);
    if (both.kind === "message") expect(both.from).toBe("+12125550102");
  });
});
