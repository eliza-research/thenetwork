import { describe, expect, test } from "vitest";
import { parseBlooioWebhook, verifyBlooioSignature, signBlooioPayload } from "../src/blooio/webhook.ts";

describe("bloo-message-direction-outgoing", () => {
  test("bloo-message-direction-outgoing", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.received", data: { message_id: "m1", sender: "+12125550101", direction: "outgoing", text: "hi" } }), 1760000000000);
    expect(ev.kind).toBe("ignored");
    const ev2 = parseBlooioWebhook(JSON.stringify({ id: "e2", type: "message.received", data: { message_id: "m2", sender: "+12125550101", direction: "inbound", text: "hi" } }), 1760000000000);
    expect(ev2.kind).toBe("message");
  });
});
