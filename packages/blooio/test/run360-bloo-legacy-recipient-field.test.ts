import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-legacy-recipient-field", () => {
  test("bloo-legacy-recipient-field", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ event: "message.received", message_id: "m1", sender: "+12125550101", recipient: "+12125550102", text: "hi", timestamp: 1760000000 }), 1760000000000);
    expect(ev.kind).toBe("message");
    if (ev.kind === "message") expect(ev.to).toBe("+12125550102");
  });
});
