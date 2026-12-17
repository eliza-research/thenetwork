import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-webhook-transport-alias", () => {
  test("bloo-webhook-transport-alias", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.received", data: { message_id: "m1", sender: "+12125550101", transport: "rcs", text: "hi" } }), 1760000000000);
    expect(ev.kind).toBe("message");
    if (ev.kind === "message") expect(ev.transport).toBe("rcs");
    const both = parseBlooioWebhook(JSON.stringify({ id: "e2", type: "message.received", data: { message_id: "m2", sender: "+12125550101", protocol: "sms", transport: "rcs", text: "hi" } }), 1760000000000);
    if (both.kind === "message") expect(both.transport).toBe("sms");
  });
});
